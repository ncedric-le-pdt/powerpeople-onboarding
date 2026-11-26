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

### B1. Application checkout (expected `b32a5f591fe94b489353af73ffe27e549b2f263b`)

```bash
git -C /home/cedric/powerpeople-onboarding rev-parse HEAD
```

### B2. Database

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 <<'ADM01_PREFLIGHT'
begin transaction read only;
\echo '== P1. migrations (before M1: newest 20261128120000 with 151, or the LCM-01 correction if it was deployed)'
select max(version) as newest, count(*) as applied from supabase_migrations.schema_migrations;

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
select rolname as member_of_write_all from pg_roles r where pg_has_role(r.oid, 'pg_write_all_data', 'member') and not rolsuper and rolname <> 'pg_write_all_data';

\echo '== P3. account counts (no identities)'
select 'office' as portal, branch, count(*) from public.office_users group by branch
union all select 'lohn', branch, count(*) from public.lohn_users group by branch order by 1, 2;
select count(*) as accounts_in_both_portals from public.office_users o join public.lohn_users l on l.id = o.id;

\echo '== P4. functions M1 redefines: every row must say match'
with expected(name, md5) as (values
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
    ('zvoove_resolve_document_export_by_evidence', 'acf68a6730be751f7af4d79d422000cb'), ('zvoove_resolve_receipt_export_by_evidence', '8fafdf15b992d3eac58b832543c2717f'))
select e.name, count(p.oid) as signatures,
       case when count(p.oid) = 1 and bool_and(md5(p.prosrc) = e.md5) then 'match' else 'DIFFERENT' end as definition
from expected e left join pg_proc p on p.proname = e.name and p.pronamespace = 'public'::regnamespace
group by e.name order by 3, 1;
rollback;
ADM01_PREFLIGHT
```

Stop and review if: an account is in both portals; `member_of_write_all` lists a role; P4 shows `DIFFERENT`.

### B3. Auth settings (prints only these)

```bash
docker inspect "$(docker ps --format '{{.Names}} {{.Image}}' | awk 'tolower($2) ~ /gotrue/ {print $1; exit}')" --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(GOTRUE_DISABLE_SIGNUP|GOTRUE_EXTERNAL_EMAIL_ENABLED|GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED|GOTRUE_PASSWORD_MIN_LENGTH|GOTRUE_JWT_EXP|GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED|GOTRUE_MFA_TOTP_ENROLL_ENABLED|GOTRUE_MFA_TOTP_VERIFY_ENABLED)='
```

A setting that is not printed is not set, and its default applies.
