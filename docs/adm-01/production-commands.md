# ADM-01 production checks (read-only, run by the owner)

Self-contained: nothing from this repository needs to be on the server. Every database block runs in a read-only transaction that ends with `rollback`. No command creates a token, calls an application function, or prints a password, key or applicant data. Do not test any finding by calling a function.

## A. Security check (urgent, independent of ADM-01)

### A1. Database

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'ADM01_SECURITY'
begin transaction read only;
\echo '== S1. roles a browser request can act as, and what they inherit'
select r.rolname as role, r.rolinherit as inherits, r.rolsuper as super, r.rolbypassrls as bypassrls,
       coalesce((select string_agg(g.rolname, ', ' order by g.rolname) from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid), '') as member_of,
       has_schema_privilege(r.oid, 'public', 'usage') as uses_public
from pg_roles r where r.rolname in ('anon', 'authenticated', 'authenticator', 'service_role') order by 1;

\echo '== S2. public functions a browser role can EFFECTIVELY execute (direct, PUBLIC or inherited). Clean database: only set_updated_at'
select p.oid::regprocedure as function,
       has_function_privilege('anon', p.oid, 'execute') as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
       p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0) as via_public,
       p.prosecdef as security_definer, coalesce(array_to_string(p.proconfig, ', '), 'NOT SET') as search_path_config,
       p.prorettype = 'trigger'::regtype as is_trigger,
       p.prosrc ~* '(insert\s+into|update\s+public\.|delete\s+from)' as writes,
       p.prosrc ~* '(auth\.(uid|role|jwt)|request\.jwt)' as checks_caller,
       pg_get_function_identity_arguments(p.oid) ~* 'token' as takes_token,
       p.proacl
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
  and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
order by writes desc, 1;

\echo '== S3. priority applicant functions, whether exposed or not'
with expected(name, md5) as (values ('assert_applicant_in_progress', '55c3bb3820557e9740a9c8831001a6a4'), ('complete_documents_step', '658075cb41def7ec0cff573157b49838'), ('consume_applicant_recovery_token', 'f4f817e4a70c5435a361b636248ff3f4'), ('create_applicant_recovery_token', '8bc48889bb70c93d226f34a5296a77d2'), ('set_bank_identification', 'cf8da849c8ae6acc0a8b4f212972e755'), ('update_address', 'e6ffe47f06d2e048e8cd26230267d48a'), ('update_bank_details', '11725c79449d5fc3c2b01f01c8489669'), ('update_personal_data', '1a4c33554cd8d1abe29a796ce3cf89c8'))
select e.name, p.oid::regprocedure as signature,
       has_function_privilege('anon', p.oid, 'execute') as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
       p.prosecdef as security_definer, array_to_string(p.proconfig, ', ') as search_path_config, p.proacl,
       case when md5(p.prosrc) = e.md5 then 'match' else 'DIFFERENT' end as body_vs_repository
from expected e left join pg_proc p on p.proname = e.name and p.pronamespace = 'public'::regnamespace
order by 1;

\echo '== S4. full definitions of every exposed function and of the priority functions'
select pg_get_functiondef(p.oid)
from pg_proc p
where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.prorettype <> 'trigger'::regtype
  and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
  and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
       or p.proname in ('create_applicant_recovery_token', 'consume_applicant_recovery_token', 'update_bank_details',
                        'set_bank_identification', 'update_address', 'update_personal_data', 'complete_documents_step'))
order by p.proname;

\echo '== S5. effective table privileges of browser roles, TRUNCATE included'
select n.nspname as schema, c.relname as table_name, r as role,
       concat_ws(',', case when has_any_column_privilege(r, c.oid, 'select') then 'SELECT' end,
                      case when has_any_column_privilege(r, c.oid, 'insert') then 'INSERT' end,
                      case when has_any_column_privilege(r, c.oid, 'update') then 'UPDATE' end,
                      case when has_table_privilege(r, c.oid, 'delete') then 'DELETE' end,
                      case when has_table_privilege(r, c.oid, 'truncate') then 'TRUNCATE' end) as privileges,
       c.relrowsecurity as row_security
from pg_class c join pg_namespace n on n.oid = c.relnamespace cross join unnest(array['anon', 'authenticated']) r
where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
  and (has_any_column_privilege(r, c.oid, 'select, insert, update') or has_table_privilege(r, c.oid, 'delete, truncate'))
order by 1, 2, 3;

\echo '== S6. tables without row security, policies, default privileges'
select relname as table_without_row_security from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not relrowsecurity;
select schemaname, tablename, policyname, cmd, roles, qual from pg_policies where schemaname in ('public', 'storage') order by 1, 2, 3;
select pg_get_userbyid(defaclrole) as owner, defaclobjtype as type, defaclacl from pg_default_acl where defaclnamespace = 'public'::regnamespace order by 1, 2;
rollback;
ADM01_SECURITY
```

### A2. Is the database API exposed?

Which containers serve it and on which addresses (`127.0.0.1` is local only, `0.0.0.0` is not):

```bash
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' | grep -Ei 'kong|postgrest|nginx|caddy|traefik'
```

Which schemas the API publishes and which role anonymous requests use (prints only these three settings):

```bash
docker inspect "$(docker ps --format '{{.Names}} {{.Image}}' | awk 'tolower($2) ~ /postgrest/ {print $1; exit}')" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(PGRST_DB_SCHEMAS|PGRST_DB_ANON_ROLE|PGRST_DB_EXTRA_SEARCH_PATH)='
```

Whether the web server forwards to it:

```bash
sudo grep -rnE 'location|proxy_pass|server_name|rest/v1|:8000' /etc/nginx/sites-enabled /etc/nginx/conf.d
```

Whether anything listens publicly on the API or database ports:

```bash
sudo ss -ltnp | grep -E ':(8000|8443|5432|6543|3000)\b'
```

### A3. Reading the result

| Result | Meaning |
|---|---|
| S2 lists only `set_updated_at` | no browser-role execution; the 28.09. finding is closed |
| a `security_definer` function that `writes` and has no `checks_caller` | **security finding**: unauthorized change possible for whoever reaches the API |
| `create_applicant_recovery_token` with `anon` true | **urgent finding**: applicant session takeover for whoever reaches the API |
| API bound to `127.0.0.1` and not forwarded by the web server | reachable only from the server itself; the grant is still wrong |

## B. ADM-01 release preflight

For production as reported on 2026-11-26: checkout `b32a5f5`; `20261130000000_reminder2_archive_hold.sql` (LCM-01, PR #188) applied by hand at 21:25:37 UTC; production-only function `rls_auto_enable()`; **no migration ledger**. Nothing here reads or creates one, and Part B changes nothing. Run it immediately before the migration, before the merged code is pulled. SEC-01 A (PR #189) was applied on 2026-11-27 with database verification passed (owner report). It changes privileges only and leaves these expectations unchanged.

### B1. Checkout and migration files

```bash
cd /home/cedric/powerpeople-onboarding && git rev-parse HEAD && git --no-optional-locks status --porcelain | head -n 20 && ls supabase/migrations/*.sql | wc -l && (export LC_ALL=C; cat supabase/migrations/*.sql | sha256sum)
```

| Expected | Value |
|---|---|
| commit | `b32a5f591fe94b489353af73ffe27e549b2f263b` |
| local changes | none |
| migration files | `151` (the LCM-01 file was applied without moving the checkout) |
| aggregate SHA-256 | `a9aee032f649ce404b75a04ff067ef3cd1941fe1bd3d8f13d145182745a7cd39` |

### B2. Database (read-only)

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60000' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'ADM01_PREFLIGHT'
begin transaction isolation level repeatable read read only;
set local search_path = public, extensions;
\echo '== P2. staff tables today'
select table_name, grantee, string_agg(privilege_type, ', ' order by privilege_type) as table_level
from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')
  and table_name in ('office_users', 'lohn_users', 'applicant_document_requirement_completions', 'applicant_document_requirement_waivers', 'applicant_change_events')
group by 1, 2 order by 1, 2;
select grantee, privilege_type, string_agg(column_name, ', ' order by column_name) as columns
from information_schema.column_privileges
where table_schema = 'public' and table_name = 'office_users' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')
group by 1, 2 order by 1, 2;
select tablename, policyname, qual from pg_policies where schemaname = 'public' and tablename in ('office_users', 'lohn_users') order by 1, 2;
select table_name, column_name from information_schema.columns where table_schema = 'public'
  and table_name in ('office_users', 'applicant_document_requirement_completions', 'applicant_document_requirement_waivers') order by 1, ordinal_position;
select conrelid::regclass as table_name, conname, pg_get_constraintdef(oid) from pg_constraint
where conrelid in ('public.office_users'::regclass, 'public.applicant_change_events'::regclass) and contype = 'c' order by 1, 2;
\echo '== P3. account counts (no identities)'
select 'office' as portal, branch, count(*) from public.office_users group by branch
union all select 'lohn', branch, count(*) from public.lohn_users group by branch order by 1, 2;

\echo '== P1. production state before M1 (every row ok, last row PREFLIGHT OK)'
with f as (
  select p.proname, p.oid, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig, md5(pg_get_functiondef(p.oid)) as def
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')),
s(part, item) as (
  select 'columns', c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
  from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
  union all
  select 'constraints', c.relname || '.' || k.conname || ':' || pg_get_constraintdef(k.oid)
  from pg_constraint k join pg_class c on c.oid = k.conrelid where c.relnamespace = 'public'::regnamespace
  union all
  select 'indexes', tablename || '.' || indexname || ':' || indexdef from pg_indexes where schemaname = 'public'
  union all
  select 'triggers', c.relname || '.' || t.tgname || ':' || t.tgenabled::text || ':' || pg_get_triggerdef(t.oid)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
  union all
  select 'policies', tablename || '.' || policyname || ':' || cmd || ':' || roles::text || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '')
  from pg_policies where schemaname = 'public'
  union all
  select 'row_security', relname || ':' || relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
  union all
  select 'enums', t.typname || ':' || string_agg(e.enumlabel, ',' order by e.enumsortorder)
  from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typnamespace = 'public'::regnamespace group by t.typname),
expected_m1(name, md5) as (values
    ('authorize_historical_receipt_generation', 'ac971b04e2696d1cb83b6c85288fa2ff'), ('internal_belehrung_assert_office_scope', '2c09306fd09c4445a3f630afa5bcbc20'),
    ('internal_information_request_assert_scope', '0da0799a82c18e89fef07ac84a765aae'), ('internal_office_last_activity', 'f2a3a70f41e8e5bb3fc9101da4d80054'),
    ('internal_staff_authorize', '8cbe9a6c81ace1f097f133fdf80cdf0f'), ('office_archive_applicant', '47d3780521d624c16e75162c2e5985d4'),
    ('office_claim_invitation_reminder', '1baafe93a2d82ae446199a0542416de9'), ('office_complete_document_requirement', '0c6e94340fdc87618a52cc735435ad14'),
    ('office_correct_applicant_email', 'b8a1a8e4b68741e73bd5b88749b4662d'), ('office_correct_zvoove_inbound_email', '6d9ae07fa0ac2c823d046b160bf0df32'),
    ('office_dismiss_zvoove_inbound_candidate', '96021dc540357ca1ebfb12057efeaa70'), ('office_get_belehrung_invitation_targets', '2e3566baa335a375672d252997378a37'),
    ('office_list_belehrung_automatic_exceptions', 'd4784590c651981c6ee7eeab2d47ce41'), ('office_record_applicant_export', '6b11b7ecfb9d1a2a029cdfac3aa82d05'),
    ('office_record_batch_applicant_export', '2a094d048fa2de99616d09099c77f0d5'), ('office_reject_applicant_document', 'f1c54293259e2f12b82ac50eff319dcb'),
    ('office_reject_document_and_request_replacement', '1def7fc44e4bd18f1d6b500ff35a2969'), ('office_release_zvoove_inbound_candidate', '4796d832a21af86175c1c6f376d0f446'),
    ('office_request_zvoove_invitation_resend', '624dd5267d860178dcd1c6d860239ceb'), ('office_resolve_retention_review', '7e2e4fa7915e3b503806dea9b7f03577'),
    ('office_restore_applicant', 'ff8aa611298f4cd583ce0abbfe2bcaf5'), ('office_set_applicant_operational_outcome', 'e3ff15762408429658678b643b57948a'),
    ('office_set_document_not_required', '9e203e71e66badbd5e75c31db6c68dbd'), ('office_suppress_applicant_onboarding', 'd054bdeb3e5553b1b895cef3624d1535'),
    ('office_transition_applicant_workflow', '1669da1d336513002d06f0b5f64c81bb'), ('office_verify_applicant_document', '8df5a4c669c322356c5c943e3f311510'),
    ('staff_get_applicant_edit_state', 'a160dd02353e6f9c1bc17f231e515fac'), ('staff_get_applicant_section', '5173176ac2cedebe652962428b2a087e'),
    ('staff_list_applicant_changes', '24feea0d661a86d64b8b4007b280f10b'), ('staff_update_applicant_profile', '3b0b61250af5b309cae8690869fe9cc2'),
    ('trg_office_activity_staff_corrections', '40cc06b7649961ebd2d28de487373aa5'), ('zvoove_export_acquire_claim', '04d4bc507d9837f101183debe2006ee2'),
    ('zvoove_resolve_document_export_by_evidence', 'acf68a6730be751f7af4d79d422000cb'), ('zvoove_resolve_receipt_export_by_evidence', '8fafdf15b992d3eac58b832543c2717f')),
checks(name, expected, actual) as (
  select 'migration 20261126090000', 'true', (to_regprocedure('public.lohn_get_archive_overview(uuid,text,text)') is not null)::text
  union all
  select 'migration 20261126100000', 'true', (exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'applicant_zvoove_document_exports' and column_name = 'failure_detail'))::text
  union all
  select 'migration 20261127090000', 'true', (coalesce(md5(pg_get_functiondef(to_regprocedure('public.lohn_get_archived_applicant_detail(uuid,uuid)'))) = '87ca9b0f8d71a430b8454ed078d2e619', false))::text
  union all
  select 'migration 20261128090000', 'true', (coalesce(md5(pg_get_functiondef(to_regprocedure('public.office_complete_document_requirement(uuid,uuid,uuid,public.branch_enum)'))) = 'dd939795cc6e6097a3f752275d7f5f92', false))::text
  union all
  select 'migration 20261128100000', 'true', (to_regclass('public.automatic_reminder_schedule') is not null)::text
  union all
  select 'migration 20261128110000', 'true', (to_regprocedure('public.lohn_archive_applicant(uuid,uuid,text)') is not null)::text
  union all
  select 'migration 20261128120000', 'true', (to_regprocedure('public.internal_applicant_exported_to_lohn(uuid)') is not null)::text
  union all
  select 'migration 20261130000000 (LCM-01, applied)', 'true', (to_regprocedure('public.internal_applicant_reminder2_hold_until(uuid)') is not null or exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'internal_applicant_reminder2_hold_until'))::text
  union all
  select 'ADM-01 objects present', 'false', (exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname in ('internal_office_actor_is_admin', 'internal_office_actor_in_branch', 'guard_office_admin_rows'))
    or exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'office_users' and column_name in ('role', 'deactivated_at')))::text
  union all
  select 'public functions', '359', count(*)::text from f
  union all
  select 'rls_auto_enable() present (production only, stays)', '1', count(*) filter (where proname = 'rls_auto_enable')::text from f
  union all
  select 'function definitions without it', '358 61c3a56b8d7580d091f5a15566c52a8b',
         count(*) filter (where proname <> 'rls_auto_enable') || ' ' || md5(string_agg(sig || '=' || def, ',' order by sig collate "C") filter (where proname <> 'rls_auto_enable')) from f
  union all
  select 'structure: ' || e.part, e.value, count(s.item) || ' ' || md5(string_agg(s.item, E'\n' order by s.item collate "C"))
  from (values ('columns', '805 b1cf3ceea21cecf1fcd6f8132b56f397'),
    ('constraints', '539 2e139eb24626f1f163c5fbcd9cd58d8c'),
    ('enums', '12 ae868e6410fc7075668a562b8e6d2f51'),
    ('indexes', '219 8ac6bd59ba603cedff266db01c4b241c'),
    ('policies', '2 70aac725a479cecc8633616e140b4d94'),
    ('row_security', '79 e7030ab409bb02bb62f3a00fb8223661'),
    ('triggers', '65 9faa41e1f74cb272d076a4b1a4e40676')) e(part, value) left join s on s.part = e.part group by e.part, e.value
  union all
  select 'functions M1 redefines that differ', 'none', coalesce(string_agg(x.name, ', ' order by x.name), 'none')
  from (select e.name from expected_m1 e left join pg_proc p on p.proname = e.name and p.pronamespace = 'public'::regnamespace
        group by e.name having not (count(p.oid) = 1 and bool_and(md5(p.prosrc) = e.md5)) or count(p.oid) = 0) x
  union all
  select 'accounts in both portals', '0', count(*)::text from public.office_users o join public.lohn_users l on l.id = o.id
  union all
  select 'extra members of pg_write_all_data', 'none', coalesce(string_agg(r.rolname, ', '), 'none') from pg_roles r
  where pg_has_role(r.oid, 'pg_write_all_data', 'member') and not r.rolsuper and r.rolname <> 'pg_write_all_data')
select name as "check", expected, actual, case when actual is not distinct from expected then 'ok' else 'STOP' end as result from checks
union all
select 'VERDICT', '0 stops', count(*) filter (where actual is distinct from expected) || ' stops',
       case when count(*) filter (where actual is distinct from expected) = 0 then 'PREFLIGHT OK' else 'PREFLIGHT FAILED' end from checks;
rollback;
ADM01_PREFLIGHT
```

P2 and P3 describe today's staff table privileges and account counts. **P1 decides: the last row must read `PREFLIGHT OK`.** Any `STOP` row, or an error, means do not continue. The checks cover migration markers, all public function definitions, table structure, the 34 functions M1 redefines and two account rules. They do not cover other grants, data, storage or other schemas. Expected values were computed on a database built from the repository files at `b32a5f5` plus the LCM-01 file.

### B3. Auth settings (prints only these)

```bash
docker inspect "$(docker ps --format '{{.Names}} {{.Image}}' | awk 'tolower($2) ~ /gotrue/ {print $1; exit}')" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(GOTRUE_DISABLE_SIGNUP|GOTRUE_EXTERNAL_EMAIL_ENABLED|GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED|GOTRUE_PASSWORD_MIN_LENGTH|GOTRUE_JWT_EXP|GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED|GOTRUE_MFA_TOTP_ENROLL_ENABLED|GOTRUE_MFA_TOTP_VERIFY_ENABLED)='
```

A setting that is not printed is not set, and its default applies.

## C. Release (only after merge and explicit approval)

Run in bash, in this order, and stop at the first failure or unexpected value. CI on the merge commit must have passed. Between C4 and C6 nobody can use "Erledigt" or "Nicht erforderlich" (`rollout.md`), so keep that window short and away from the scheduled reminder and archive runs. No timer or setting changes. `M` below is the full merge commit of PR #187; it is filled in after the merge.

### C1. Read-only preflight

Run B1, B2 and B3 now, before the checkout moves. B2 must end with `PREFLIGHT OK`.

### C2. Backup

Continue only on `BACKUP OK`.

```bash
(
set -euo pipefail
trap 'rc=$?; [ "$rc" -eq 0 ] || echo "BACKUP FAILED (exit $rc)"' EXIT
umask 077
D="$HOME/backups/pp-before-adm01-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$HOME/backups"
mkdir "$D"
docker exec supabase-db pg_dump -U postgres -Fc postgres > "$D/full.dump"
test -s "$D/full.dump"
docker exec -i supabase-db pg_restore -f /dev/null < "$D/full.dump"
docker exec -i supabase-db pg_restore --list < "$D/full.dump" > "$D/toc.list"
grep -q ' TABLE DATA public applicants ' "$D/toc.list"
rows="$(docker exec -i supabase-db pg_restore -a -n public -t applicants -f - < "$D/full.dump" | awk '/^COPY public\.applicants /{c=1; next} c && /^\\\.$/{c=0} c{n++} END{print n+0}')"
test "$rows" -gt 0
( cd "$D" && sha256sum full.dump > full.dump.sha256 && sha256sum -c full.dump.sha256 )
echo "BACKUP OK: $D (applicants rows in archive: $rows)"
)
```

### C3. Check out the exact merge commit

```bash
cd /home/cedric/powerpeople-onboarding && M=REPLACE_WITH_MERGE_COMMIT && git fetch origin && git diff --quiet b32a5f591fe94b489353af73ffe27e549b2f263b "$M" -- package.json package-lock.json && git checkout --detach "$M" && sha256sum supabase/migrations/20261129090000_office_admin_role.sql && ls supabase/migrations/*.sql | wc -l && (export LC_ALL=C; cat supabase/migrations/*.sql | sha256sum)
```

| Expected | Value |
|---|---|
| M1 file | `0a2989cded2e9bb35ea7c4adcaba0ca9ec706d61471f7b68eb5656c89cc10620` |
| migration files | `154` |
| aggregate SHA-256 | `50769adc3e3b450c0d0fd7ce671160c3b2d7724f2f7feebec2866a6242649522` |

No output and a failure means the dependencies differ or the commit is missing: stop. The dependencies are unchanged, so there is no `npm ci`. A merge that brings further commits changes the count and aggregate.

### C4. Apply M1

Apply **only this file**, once. Never re-apply the LCM-01 or SEC-01 A file and never use a tool that applies all pending migrations (M1 runs after both although its number is lower). One transaction, bounded lock and statement timeouts. Expect `APPLY OK`.

```bash
date '+%Y-%m-%d %H:%M:%S' > ~/adm01.applied && docker exec -i -e PGOPTIONS='-c lock_timeout=5s -c statement_timeout=60s' supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1 < /home/cedric/powerpeople-onboarding/supabase/migrations/20261129090000_office_admin_role.sql && echo 'APPLY OK' || echo 'APPLY FAILED'
```

`APPLY FAILED` means nothing was applied: return the checkout with `git checkout --detach b32a5f591fe94b489353af73ffe27e549b2f263b` and stop. A second run after success fails on the first changed column and leaves the database unchanged.

### C5. Check the database

The last row must read `PREFLIGHT OK`:

```bash
docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60000' supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'ADM01_AFTER'
begin transaction isolation level repeatable read read only;
set local search_path = public, extensions;
with f as (
  select p.proname, p.oid, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig, md5(pg_get_functiondef(p.oid)) as def
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')),
s(part, item) as (
  select 'columns', c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
  from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
  union all
  select 'constraints', c.relname || '.' || k.conname || ':' || pg_get_constraintdef(k.oid)
  from pg_constraint k join pg_class c on c.oid = k.conrelid where c.relnamespace = 'public'::regnamespace
  union all
  select 'indexes', tablename || '.' || indexname || ':' || indexdef from pg_indexes where schemaname = 'public'
  union all
  select 'triggers', c.relname || '.' || t.tgname || ':' || t.tgenabled::text || ':' || pg_get_triggerdef(t.oid)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
  union all
  select 'policies', tablename || '.' || policyname || ':' || cmd || ':' || roles::text || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '')
  from pg_policies where schemaname = 'public'
  union all
  select 'row_security', relname || ':' || relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
  union all
  select 'enums', t.typname || ':' || string_agg(e.enumlabel, ',' order by e.enumsortorder)
  from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typnamespace = 'public'::regnamespace group by t.typname),
checks(name, expected, actual) as (
  select 'ADM-01 objects present', 'true', (exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname in ('internal_office_actor_is_admin', 'internal_office_actor_in_branch', 'guard_office_admin_rows'))
    or exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'office_users' and column_name in ('role', 'deactivated_at')))::text
  union all
  select 'LCM-01 hold still present', 'true', exists (select 1 from f where proname = 'internal_applicant_reminder2_hold_until')::text
  union all
  select 'public functions', '362', count(*)::text from f
  union all
  select 'function definitions without rls_auto_enable', '361 32d57c1e112bc1b354120c05e02e4cf0',
         count(*) filter (where proname <> 'rls_auto_enable') || ' ' || md5(string_agg(sig || '=' || def, ',' order by sig collate "C") filter (where proname <> 'rls_auto_enable')) from f
  union all
  select 'structure: ' || e.part, e.value, count(s.item) || ' ' || md5(string_agg(s.item, E'\n' order by s.item collate "C"))
  from (values ('columns', '813 531cf50c946aa828b451199c4b65caa2'),
    ('constraints', '543 1a52747dd2fabcb14b50bcfbccd8cec8'),
    ('enums', '12 ae868e6410fc7075668a562b8e6d2f51'),
    ('indexes', '219 8ac6bd59ba603cedff266db01c4b241c'),
    ('policies', '2 aec90dc4ca02f0b0b9bcdec57b7d49bd'),
    ('row_security', '79 e7030ab409bb02bb62f3a00fb8223661'),
    ('triggers', '66 5a033202d8ba8b0b952c38d1bc17729f')) e(part, value) left join s on s.part = e.part group by e.part, e.value
  union all
  select 'new ADM-01 helpers executable by browser roles or the application', '0', count(*)::text from f
  where proname in ('internal_office_actor_is_admin', 'internal_office_actor_in_branch')
    and (has_function_privilege('anon', oid, 'execute') or has_function_privilege('authenticated', oid, 'execute') or has_function_privilege('service_role', oid, 'execute')))
select name as "check", expected, actual, case when actual is not distinct from expected then 'ok' else 'STOP' end as result from checks
union all
select 'VERDICT', '0 stops', count(*) filter (where actual is distinct from expected) || ' stops',
       case when count(*) filter (where actual is distinct from expected) = 0 then 'PREFLIGHT OK' else 'PREFLIGHT FAILED' end from checks;
rollback;
ADM01_AFTER
```

### C6. Build and restart

```bash
cd /home/cedric/powerpeople-onboarding && npm run build && echo 'BUILD OK' || echo 'BUILD FAILED'
```

Restart only on `BUILD OK`:

```bash
sudo systemctl restart powerpeople-onboarding.service && sleep 10 && systemctl is-active powerpeople-onboarding.service
```

Expect `active`. Then the smoke test and provisioning of `rollout.md`, steps 5 to 7. On a failed build or restart follow the rollback in `rollout.md`.

### C7. Log check

About 30 minutes after applying. `INCONCLUSIVE` means the query worked and there is nothing to judge yet: repeat later. It is not a failure.

```bash
(
since="$(cat ~/adm01.applied)" && [ -n "$since" ] || { echo 'CHECK FAILED: apply time unknown'; exit 2; }
sudo systemctl cat powerpeople-onboarding.service >/dev/null || { echo 'CHECK FAILED: service not found'; exit 2; }
log="$(sudo journalctl -q -u powerpeople-onboarding.service --since "$since" --no-pager)" || { echo 'CHECK FAILED: journal query failed'; exit 2; }
[ -n "$log" ] || { echo "INCONCLUSIVE: query worked, no log lines since $since"; exit 3; }
total="$(printf '%s\n' "$log" | wc -l)"
hits="$(printf '%s\n' "$log" | grep -cE '42501|PGRST202')"; rc=$?
[ "$rc" -le 1 ] || { echo 'CHECK FAILED: search failed'; exit 2; }
[ "$hits" -eq 0 ] || { echo "ERRORS FOUND: $hits lines since $since"; exit 1; }
echo "OK: no 42501 or PGRST202 in $total log lines since $since"
)
```
