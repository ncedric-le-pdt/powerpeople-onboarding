-- Seeds representative PRE-MIGRATION data using only the pre-migration schema
-- and RPCs, then snapshots it. Everything is synthetic (example.invalid).
\set ON_ERROR_STOP on

create schema if not exists upgrade_check;
drop table if exists upgrade_check.rows_before, upgrade_check.functions_before, upgrade_check.ids;

insert into public.zvoove_office_branches (zvoove_office_id, branch)
values (100, 'Mannheim') on conflict do nothing;

-- Three applicants through the real applicant RPCs.
select public.create_applicant_session('upg-staff-1@example.invalid', '+49 151 1', 'upg-staff-hash-1', gen_random_uuid()) as app1 \gset
select public.create_applicant_session('upg-staff-2@example.invalid', '+49 151 2', 'upg-staff-hash-2', gen_random_uuid()) as app2 \gset
select public.create_applicant_session('upg-staff-3@example.invalid', '+49 151 3', 'upg-staff-hash-3', gen_random_uuid()) as app3 \gset

select public.update_personal_data(a, 'Upg', 'Staff', date '1990-05-15', 'Berlin', 'Deutschland', 'Deutschland', 'Männlich', 'Herr', 'Ledig', 'Mannheim'::public.branch_enum)
from unnest(array[:'app1', :'app2', :'app3']::uuid[]) a;
select public.update_address(a, 'Musterstraße', '12a', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789')
from unnest(array[:'app1', :'app2', :'app3']::uuid[]) a;
select public.update_employment_v2(a, 'employed', null, null, false, null, null, null, 'Beispiel GmbH', 'full_time',
  false, null, null, null, null, false, null, extract(year from now())::integer, null)
from unnest(array[:'app1', :'app2', :'app3']::uuid[]) a;
select public.update_bank_details(a, 'Max Mustermann', 'DE89370400440532013000', null, null)
from unnest(array[:'app1', :'app2', :'app3']::uuid[]) a;
select public.update_additional_info(a, 'gesetzlich', 'self', 'AOK', null, null)
from unnest(array[:'app1', :'app2', :'app3']::uuid[]) a;

-- app2 and app3 submit; app1 stays in progress.
select public.submit_applicant_onboarding(a, true, true, false, 'upg-v1')
from unnest(array[:'app2', :'app3']::uuid[]) a;

-- Zvoove links for the submitted applicants.
select public.zvoove_create_link(:'app2', '9770000002', 'candidate', '770000002', 100);
select public.zvoove_create_link(:'app3', '9770000003', 'candidate', '770000003', 100);

-- app3 has been exported to Zvoove (test-only shortcut for the outcome of a
-- real export: workflow 'exported' plus a successful full attempt).
update public.applicant_office_workflow set status = 'exported' where applicant_id = :'app3';
insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, resolved_at)
values (:'app3', '9770000003', 'success', 'full', now());

-- Staff users that the verification will use.
select gen_random_uuid() as office_user \gset
select gen_random_uuid() as lohn_user \gset
insert into auth.users (id, aud, role, email) values
  (:'office_user', 'authenticated', 'authenticated', 'upg-staff-office@example.invalid'),
  (:'lohn_user', 'authenticated', 'authenticated', 'upg-staff-lohn@example.invalid');
insert into public.office_users (id, full_name, branch) values (:'office_user', 'Olga Office', 'Mannheim');
insert into public.lohn_users (id, full_name, branch) values (:'lohn_user', 'Lena Lohn', 'Mannheim');

-- Snapshots (jsonb per row) of everything the migration must leave untouched.
create table upgrade_check.rows_before as
select 'applicants' as tbl, a.id::text as k, to_jsonb(a) as j from public.applicants a where a.id in (:'app1', :'app2', :'app3')
union all select 'profiles', p.applicant_id::text, to_jsonb(p) from public.applicant_profiles p where p.applicant_id in (:'app1', :'app2', :'app3')
union all select 'workflow', w.applicant_id::text, to_jsonb(w) from public.applicant_office_workflow w where w.applicant_id in (:'app1', :'app2', :'app3')
union all select 'links', l.id::text, to_jsonb(l) from public.zvoove_links l where l.applicant_id in (:'app1', :'app2', :'app3')
union all select 'attempts', x.id::text, to_jsonb(x) from public.applicant_zvoove_export_attempts x where x.applicant_id in (:'app1', :'app2', :'app3')
union all select 'workflow_events', e.id::text, to_jsonb(e) from public.applicant_workflow_events e where e.applicant_id in (:'app1', :'app2', :'app3')
union all select 'office_users', u.id::text, to_jsonb(u) from public.office_users u where u.id = :'office_user'
union all select 'lohn_users', u.id::text, to_jsonb(u) from public.lohn_users u where u.id = :'lohn_user';

create table upgrade_check.functions_before as
select p.oid::regprocedure::text as sig, p.prosecdef, p.proconfig::text as cfg,
  coalesce((select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type)
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a), '') as acl
from pg_proc p where p.pronamespace = 'public'::regnamespace;

create table upgrade_check.ids as
select :'app1'::uuid as app1, :'app2'::uuid as app2, :'app3'::uuid as app3,
       :'office_user'::uuid as office_user, :'lohn_user'::uuid as lohn_user;
\echo seeded
