-- Seeds representative PRE-MIGRATION data using only the pre-migration schema
-- and RPCs, then snapshots it. Everything is synthetic (example.invalid).
-- BANK-01 upgrade test: five applicants covering a valid draft, two
-- legacy-invalid drafts, a submitted applicant with legacy-invalid bank data
-- and a draft that never reached the bank step.
\set ON_ERROR_STOP on

create schema if not exists upgrade_check;
drop table if exists upgrade_check.rows_before, upgrade_check.functions_before, upgrade_check.ids;

insert into public.zvoove_office_branches (zvoove_office_id, branch)
values (100, 'Mannheim') on conflict do nothing;

select public.create_applicant_session('upg-bank-1@example.invalid', '+49 151 1', 'upg-bank-hash-1', gen_random_uuid()) as app1 \gset
select public.create_applicant_session('upg-bank-2@example.invalid', '+49 151 2', 'upg-bank-hash-2', gen_random_uuid()) as app2 \gset
select public.create_applicant_session('upg-bank-3@example.invalid', '+49 151 3', 'upg-bank-hash-3', gen_random_uuid()) as app3 \gset
select public.create_applicant_session('upg-bank-4@example.invalid', '+49 151 4', 'upg-bank-hash-4', gen_random_uuid()) as app4 \gset
select public.create_applicant_session('upg-bank-5@example.invalid', '+49 151 5', 'upg-bank-hash-5', gen_random_uuid()) as app5 \gset

-- app1..app4 complete every step through the real RPCs; app5 stays a bare draft.
select public.update_personal_data(a, 'Upg', 'Bank', date '1990-05-15', 'Berlin', 'Deutschland', 'Deutschland', 'Männlich', 'Herr', 'Ledig', 'Mannheim'::public.branch_enum)
from unnest(array[:'app1', :'app2', :'app3', :'app4']::uuid[]) a;
select public.update_address(a, 'Musterstraße', '12a', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789')
from unnest(array[:'app1', :'app2', :'app3', :'app4']::uuid[]) a;
select public.update_employment_v2(a, 'employed', null, null, false, null, null, null, 'Beispiel GmbH', 'full_time',
  false, null, null, null, null, false, null, extract(year from now())::integer, null)
from unnest(array[:'app1', :'app2', :'app3', :'app4']::uuid[]) a;
select public.update_bank_details(a, 'Max Mustermann', 'DE89370400440532013000', null, null)
from unnest(array[:'app1', :'app2', :'app3', :'app4']::uuid[]) a;
select public.update_additional_info(a, 'gesetzlich', 'self', 'AOK', null, null)
from unnest(array[:'app1', :'app2', :'app3', :'app4']::uuid[]) a;

-- app4 is submitted while its bank data is still valid, then damaged below.
select public.submit_applicant_onboarding(:'app4', true, true, false, 'upg-v1');
select public.zvoove_create_link(:'app4', '9780000004', 'candidate', '780000004', 100);

-- Legacy-invalid bank data, written directly (the pre-migration RPCs accept
-- anything, which is exactly how such rows could have come to exist).
update public.applicant_profiles set account_holder = '   ' where applicant_id = :'app2';
update public.applicant_profiles set iban = 'DE89370400440532013001' where applicant_id = :'app3';
update public.applicant_profiles set account_holder = '' where applicant_id = :'app4';

select gen_random_uuid() as office_user \gset
insert into auth.users (id, aud, role, email) values
  (:'office_user', 'authenticated', 'authenticated', 'upg-bank-office@example.invalid');
insert into public.office_users (id, full_name, branch) values (:'office_user', 'Olga Office', 'Mannheim');

create table upgrade_check.rows_before as
select 'applicants' as tbl, a.id::text as k, to_jsonb(a) as j from public.applicants a where a.id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'profiles', p.applicant_id::text, to_jsonb(p) from public.applicant_profiles p where p.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'workflow', w.applicant_id::text, to_jsonb(w) from public.applicant_office_workflow w where w.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'workflow_events', e.id::text, to_jsonb(e) from public.applicant_workflow_events e where e.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'links', l.id::text, to_jsonb(l) from public.zvoove_links l where l.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'office_users', u.id::text, to_jsonb(u) from public.office_users u where u.id = :'office_user';

create table upgrade_check.functions_before as
select p.oid::regprocedure::text as sig, p.prosecdef, p.proconfig::text as cfg, pg_get_userbyid(p.proowner) as owner,
  coalesce((select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type)
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a), '') as acl
from pg_proc p where p.pronamespace = 'public'::regnamespace;

create table upgrade_check.ids as
select :'app1'::uuid as app1, :'app2'::uuid as app2, :'app3'::uuid as app3, :'app4'::uuid as app4, :'app5'::uuid as app5,
       :'office_user'::uuid as office_user;
\echo seeded
