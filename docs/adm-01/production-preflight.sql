-- ADM-01 release preflight (before M1). READ-ONLY. Same SQL as section B2 of production-commands.md.
begin transaction isolation level repeatable read read only;
set local search_path = public, extensions;
\echo '== P1. database state, derived from the catalog (no migration ledger is used)'
select to_regclass('supabase_migrations.schema_migrations') is not null as ledger_table_present_informational;
select to_regprocedure('public.lohn_get_archive_overview(uuid,text,text)') is not null as m20261126090000,
       exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'applicant_zvoove_document_exports' and column_name = 'failure_detail') as m20261126100000,
       coalesce(md5(pg_get_functiondef(to_regprocedure('public.lohn_get_archived_applicant_detail(uuid,uuid)'))) = '87ca9b0f8d71a430b8454ed078d2e619', false) as m20261127090000,
       coalesce(md5(pg_get_functiondef(to_regprocedure('public.office_complete_document_requirement(uuid,uuid,uuid,public.branch_enum)'))) = 'dd939795cc6e6097a3f752275d7f5f92', false) as m20261128090000,
       to_regclass('public.automatic_reminder_schedule') is not null as m20261128100000,
       to_regprocedure('public.lohn_archive_applicant(uuid,uuid,text)') is not null as m20261128110000,
       to_regprocedure('public.internal_applicant_exported_to_lohn(uuid)') is not null as m20261128120000,
       exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'internal_applicant_reminder2_hold_until') as lcm01_20261130000000,
       exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname in ('internal_office_actor_is_admin', 'internal_office_actor_in_branch', 'guard_office_admin_rows'))
         or exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'office_users' and column_name in ('role', 'deactivated_at')) as adm01_any_object;

with f as (
  select p.proname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as sig, md5(pg_get_functiondef(p.oid)) as def
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'))
select count(*) as functions, count(*) filter (where proname <> 'rls_auto_enable') as functions_without_rls_auto_enable,
       md5(string_agg(sig || '=' || def, ',' order by sig collate "C") filter (where proname <> 'rls_auto_enable')) as function_fingerprint
from f;

with s(part, item) as (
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
  from pg_type t join pg_enum e on e.enumtypid = t.oid where t.typnamespace = 'public'::regnamespace group by t.typname)
select part, count(*) as items, md5(string_agg(item, E'\n' order by item collate "C")) as fingerprint from s group by part order by part;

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
