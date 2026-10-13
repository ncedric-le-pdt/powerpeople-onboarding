-- Seeds representative PRE-MIGRATION data using only the pre-migration schema and RPCs
-- (everything through 20261026100000, i.e. EIN-01B included), then snapshots it. All data is
-- synthetic (example.invalid). EIN-01C upgrade test:
--   app1  complete German draft, IBAN saved WITHOUT bank identification (saved before BANK-02)
--   app2  complete German draft WITH a stored identification (saved by the BANK-02 bank step)
--   app3  bare draft
--   app4  already submitted through the five-argument RPC (has an EIN-01B v1 snapshot)
--   app5  already submitted through the strict v2 RPC (has an EIN-01B v1 snapshot, confirmed)
\set ON_ERROR_STOP on

create schema if not exists upgrade_check;
drop table if exists upgrade_check.rows_before, upgrade_check.functions_before, upgrade_check.ids;

insert into public.zvoove_office_branches (zvoove_office_id, branch)
values (100, 'Mannheim') on conflict do nothing;

select gen_random_uuid() as r1 \gset
select gen_random_uuid() as r5 \gset
select public.create_applicant_session('upg-ev-1@example.invalid', '+49 151 1', 'upg-ev-hash-1', :'r1'::uuid) as app1 \gset
select public.create_applicant_session('upg-ev-2@example.invalid', '+49 151 2', 'upg-ev-hash-2', gen_random_uuid()) as app2 \gset
select public.create_applicant_session('upg-ev-3@example.invalid', '+49 151 3', 'upg-ev-hash-3', gen_random_uuid()) as app3 \gset
select public.create_applicant_session('upg-ev-4@example.invalid', '+49 151 4', 'upg-ev-hash-4', gen_random_uuid()) as app4 \gset
select public.create_applicant_session('upg-ev-5@example.invalid', '+49 151 5', 'upg-ev-hash-5', :'r5'::uuid) as app5 \gset

select public.update_personal_data(a, 'Upg', 'Evidence', date '1990-05-15', 'Berlin', 'Deutschland', 'Deutschland', 'Männlich', 'Herr', 'Ledig', 'Mannheim')
from unnest(array[:'app1', :'app2', :'app4', :'app5']::uuid[]) a;
select public.update_address(a, 'Musterstraße', '12a', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789')
from unnest(array[:'app1', :'app2', :'app4', :'app5']::uuid[]) a;
select public.update_employment_v2(a, 'employed', null, null, false, null, null, null, 'Beispiel GmbH', 'full_time',
  false, null, null, null, null, false, null, extract(year from now())::integer, null)
from unnest(array[:'app1', :'app2', :'app4', :'app5']::uuid[]) a;

-- app1: the five-argument call of a pre-BANK-02 build (no identification parameters at all)
select public.update_bank_details(:'app1', 'Max Mustermann', 'DE89370400440532013000', null, null);
-- app2: the BANK-02 bank step (identification written with the IBAN)
select public.update_bank_details(:'app2', 'Max Mustermann', 'DE89370400440532013000', null, null,
  '37040044', 'Commerzbank', 'COBADEFFXXX', 'identified', '2026-09-07');
select public.update_bank_details(:'app4', 'Max Mustermann', 'DE02120300000000202051', null, null);
select public.update_bank_details(:'app5', 'Max Mustermann', 'GB29NWBK60161331926819', null, null,
  null, null, null, 'not_applicable', '2026-09-07');
select public.update_additional_info(a, 'gesetzlich', 'self', 'AOK', null, null)
from unnest(array[:'app1', :'app2', :'app4', :'app5']::uuid[]) a;

select public.submit_applicant_onboarding(:'app4', true, true, false, '2026-09-04-v1');
select catalog_jcs_sha256 as v1hash from public.onboarding_form_versions where form_version = '2026-10-26-v1' \gset
select public.submit_applicant_onboarding_v2(:'app5', true, true, false, '2026-09-04-v1', '2026-10-26-v1', :'v1hash', :'r5'::uuid);

create table upgrade_check.ids as
  select :'app1'::uuid as app1, :'app2'::uuid as app2, :'app3'::uuid as app3, :'app4'::uuid as app4,
         :'app5'::uuid as app5, :'r1'::uuid as r1, :'r5'::uuid as r5;

create table upgrade_check.rows_before as
select 'applicants' as tbl, a.id::text as k, to_jsonb(a) as j from public.applicants a where a.id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'profiles', p.applicant_id::text, to_jsonb(p) from public.applicant_profiles p where p.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'workflow', w.applicant_id::text, to_jsonb(w) from public.applicant_office_workflow w where w.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'submissions', s.applicant_id::text, to_jsonb(s) from public.applicant_submissions s where s.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'access_events', e.id::text, to_jsonb(e) from public.applicant_access_events e where e.applicant_id in (:'app1', :'app2', :'app3', :'app4', :'app5')
union all select 'form_versions', f.form_version, to_jsonb(f) from public.onboarding_form_versions f;

create table upgrade_check.functions_before as
select p.oid::regprocedure::text as sig, p.prosecdef, p.proconfig::text as cfg, pg_get_userbyid(p.proowner) as owner,
  coalesce((select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type)
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a), '') as acl
from pg_proc p where p.pronamespace = 'public'::regnamespace;
