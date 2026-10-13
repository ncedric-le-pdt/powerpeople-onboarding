-- Seeds representative PRE-MIGRATION data using only the pre-migration schema
-- and RPCs (everything through 20261025090000), then snapshots it. All data is
-- synthetic (example.invalid). BANK-02 upgrade test: a German draft, a draft
-- with a foreign IBAN, a bare draft and a submitted applicant.
\set ON_ERROR_STOP on

create schema if not exists upgrade_check;
drop table if exists upgrade_check.rows_before, upgrade_check.functions_before, upgrade_check.ids;

insert into public.zvoove_office_branches (zvoove_office_id, branch)
values (100, 'Mannheim') on conflict do nothing;

select public.create_applicant_session('upg-id-1@example.invalid', '+49 151 1', 'upg-id-hash-1', gen_random_uuid()) as app1 \gset
select public.create_applicant_session('upg-id-2@example.invalid', '+49 151 2', 'upg-id-hash-2', gen_random_uuid()) as app2 \gset
select public.create_applicant_session('upg-id-3@example.invalid', '+49 151 3', 'upg-id-hash-3', gen_random_uuid()) as app3 \gset
select public.create_applicant_session('upg-id-4@example.invalid', '+49 151 4', 'upg-id-hash-4', gen_random_uuid()) as app4 \gset

-- app1, app2, app4 complete every step through the real RPCs; app3 stays a bare draft.
select public.update_personal_data(a, 'Upg', 'Ident', date '1990-05-15', 'Berlin', 'Deutschland', 'Deutschland', 'Männlich', 'Herr', 'Ledig', 'Mannheim')
from unnest(array[:'app1', :'app2', :'app4']::uuid[]) a;
select public.update_address(a, 'Musterstraße', '12a', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789')
from unnest(array[:'app1', :'app2', :'app4']::uuid[]) a;
select public.update_employment_v2(a, 'employed', null, null, false, null, null, null, 'Beispiel GmbH', 'full_time',
  false, null, null, null, null, false, null, extract(year from now())::integer, null)
from unnest(array[:'app1', :'app2', :'app4']::uuid[]) a;
select public.update_bank_details(:'app1', 'Max Mustermann', 'DE89370400440532013000', null, null);
select public.update_bank_details(:'app2', 'Max Mustermann', 'GB29NWBK60161331926819', null, null);
select public.update_bank_details(:'app4', 'Max Mustermann', 'DE02120300000000202051', null, null);
select public.update_additional_info(a, 'gesetzlich', 'self', 'AOK', null, null)
from unnest(array[:'app1', :'app2', :'app4']::uuid[]) a;
select public.submit_applicant_onboarding(:'app4', true, true, false, 'upg-v1');

create table upgrade_check.ids as select :'app1'::uuid as app1, :'app2'::uuid as app2, :'app3'::uuid as app3, :'app4'::uuid as app4;

create table upgrade_check.rows_before as
select 'applicants' as tbl, a.id::text as k, to_jsonb(a) as j from public.applicants a where a.id in (:'app1', :'app2', :'app3', :'app4')
union all select 'profiles', p.applicant_id::text, to_jsonb(p) from public.applicant_profiles p where p.applicant_id in (:'app1', :'app2', :'app3', :'app4')
union all select 'workflow', w.applicant_id::text, to_jsonb(w) from public.applicant_office_workflow w where w.applicant_id in (:'app1', :'app2', :'app3', :'app4')
union all select 'documents', d.id::text, to_jsonb(d) from public.applicant_documents d where d.applicant_id in (:'app1', :'app2', :'app3', :'app4');

create table upgrade_check.functions_before as
select p.oid::regprocedure::text as sig, p.prosecdef, p.proconfig::text as cfg, pg_get_userbyid(p.proowner) as owner,
  coalesce((select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type)
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a), '') as acl
from pg_proc p where p.pronamespace = 'public'::regnamespace;
