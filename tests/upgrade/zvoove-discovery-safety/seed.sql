-- Seeds representative PRE-TICKET production-shaped data using the pre-ticket
-- schema and RPCs only, then snapshots it. Everything seeded carries a
-- resource id starting with '77000' so it can be told apart and removed.
\set ON_ERROR_STOP on

create schema if not exists upgrade_check;
drop table if exists upgrade_check.inbound_before, upgrade_check.rows_before, upgrade_check.functions_before;

insert into public.zvoove_office_branches (zvoove_office_id, branch)
values (100, 'Mannheim') on conflict do nothing;

-- One historical row per pre-ticket status, plus an administrative discovery.
insert into public.zvoove_inbound_candidates
  (id, zvoove_resource_id, status, zvoove_office_id, attempt_count, last_error_code, discovery_source, discovery_actor, discovery_reason)
values
  ('00000000-0000-4000-8000-0000000a0001', '770000001', 'discovered', null, 0, null, 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0002', '770000002', 'processing_failed', 100, 3, 'timeout', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0003', '770000003', 'import_failed', 100, 1, 'P0005', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0004', '770000004', 'email_missing', 100, 2, 'email_missing', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0005', '770000005', 'office_unmapped', 500, 1, 'office_unmapped', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0006', '770000006', 'personalnummer_unresolved', 100, 1, null, 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0007', '770000007', 'candidate_data_incomplete', 100, 1, 'candidate_data_incomplete', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0008', '770000008', 'identity_conflict', 100, 1011, 'identity_conflict', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a0009', '770000009', 'candidate_not_found', 100, 7, 'not_found', 'changelog', null, null),
  ('00000000-0000-4000-8000-0000000a000a', '770000010', 'discovered', 100, 0, null, 'administrative', 'ops', 'upgrade test');

-- Three imported candidates created through the real pre-ticket import RPC,
-- like the ones imported in production.
insert into public.zvoove_inbound_candidates (id, zvoove_resource_id, status, zvoove_office_id)
values
  ('00000000-0000-4000-8000-0000000b0001', '770000101', 'discovered', 100),
  ('00000000-0000-4000-8000-0000000b0002', '770000102', 'discovered', 100),
  ('00000000-0000-4000-8000-0000000b0003', '770000103', 'discovered', 100);

select claim_token as t1 from public.zvoove_inbound_claim_candidate('00000000-0000-4000-8000-0000000b0001') \gset
select applicant_id as app1 from public.zvoove_inbound_import_candidate(
  '00000000-0000-4000-8000-0000000b0001', :'t1', '770000101', '770000101', 100,
  'Upg', 'One', 'upg-one@example.invalid', null, 'upg-hash-1', 'candidate_id') \gset

select claim_token as t2 from public.zvoove_inbound_claim_candidate('00000000-0000-4000-8000-0000000b0002') \gset
select applicant_id as app2 from public.zvoove_inbound_import_candidate(
  '00000000-0000-4000-8000-0000000b0002', :'t2', '770000102', '770000102', 100,
  'Upg', 'Two', 'upg-two@example.invalid', '+49 1', 'upg-hash-2', 'external_payroll_employee_number') \gset

select claim_token as t3 from public.zvoove_inbound_claim_candidate('00000000-0000-4000-8000-0000000b0003') \gset
select applicant_id as app3 from public.zvoove_inbound_import_candidate(
  '00000000-0000-4000-8000-0000000b0003', :'t3', '770000103', '770000103', 100,
  'Upg', 'Three', 'upg-three@example.invalid', null, 'upg-hash-3', 'candidate_id') \gset

-- Invitations as the pre-ticket pipeline would have produced them.
select count(*) from public.zvoove_invitation_reconcile() \gset
update public.applicant_invitations
set status = 'sent', sent_at = now() - interval '3 days', attempt_count = 1, last_attempted_at = now() - interval '3 days'
where applicant_id in (:'app1', :'app2', :'app3');

-- app1: like the incident applicants (in_progress, first activity 3 days ago,
-- resume token consumed, nothing else). app2: already submitted.
-- app3: in_progress with an automatic reminder already sent.
update public.applicants set first_activity_at = now() - interval '3 days', last_activity_at = now() - interval '3 days'
where id in (:'app1', :'app2', :'app3');
update public.applicants set status = 'submitted', submitted_at = now() - interval '1 day' where id = :'app2';
insert into public.applicant_document_reminders
  (applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types, sent_at)
values (:'app3', null, 'automatic_reminder', 'standard', 'sent', 'upg-three@example.invalid', array['passport'], now() - interval '1 day');

-- Snapshots (jsonb per row) of everything the migration must leave untouched.
create table upgrade_check.rows_before as
select 'inbound' as tbl, id::text as k, to_jsonb(t) as j from public.zvoove_inbound_candidates t where zvoove_resource_id like '77000%'
union all select 'applicants', a.id::text, to_jsonb(a) from public.applicants a where a.id in (:'app1', :'app2', :'app3')
union all select 'profiles', p.applicant_id::text, to_jsonb(p) from public.applicant_profiles p where p.applicant_id in (:'app1', :'app2', :'app3')
union all select 'links', l.id::text, to_jsonb(l) from public.zvoove_links l where l.applicant_id in (:'app1', :'app2', :'app3')
union all select 'invitations', i.id::text, to_jsonb(i) from public.applicant_invitations i where i.applicant_id in (:'app1', :'app2', :'app3')
union all select 'reminders', r.id::text, to_jsonb(r) from public.applicant_document_reminders r where r.applicant_id in (:'app1', :'app2', :'app3');

create table upgrade_check.functions_before as
select p.oid::regprocedure::text as sig, p.prosecdef, p.proconfig::text as cfg,
  coalesce((select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type)
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a), '') as acl
from pg_proc p where p.pronamespace = 'public'::regnamespace;

create table upgrade_check.ids as select :'app1'::uuid as app1, :'app2'::uuid as app2, :'app3'::uuid as app3;
\echo seeded
