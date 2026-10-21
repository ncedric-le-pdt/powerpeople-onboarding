-- Production-shaped data written with the PRE-migration schema only, then snapshotted.
--   applicant A1: in progress, bank details saved (the step the new question joins), question not there yet.
--   applicant A2: submitted and exported (candidate link), with an EIN-01B submission snapshot (catalog v3).
\set ON_ERROR_STOP on
set session_replication_role = replica;

create schema if not exists upgrade_check;
drop table if exists upgrade_check.ids, upgrade_check.rows_before, upgrade_check.defs_before, upgrade_check.catalog_before, upgrade_check.detail_before;
create table upgrade_check.ids as select
  '99200000-0000-4000-8000-0000000000a1'::uuid as a1, '99200000-0000-4000-8000-0000000000a2'::uuid as a2;

insert into public.zvoove_office_branches (zvoove_office_id, branch) values (100, 'Mannheim') on conflict do nothing;

insert into public.applicants (id, email, resume_token_hash, status, submitted_at, current_step) values
  ('99200000-0000-4000-8000-0000000000a1', 'upg3-a@example.invalid', 'upg3-hash-a1', 'in_progress', null, 5),
  ('99200000-0000-4000-8000-0000000000a2', 'upg3-b@example.invalid', 'upg3-hash-a2', 'submitted', '2026-10-27 08:00:00+00', 8);

insert into public.applicant_profiles
  (applicant_id, branch, first_name, last_name, account_holder, iban, tax_id, has_secondary_employment, prior_agency_employer_name, had_temp_agency_employment_18m) values
  ('99200000-0000-4000-8000-0000000000a1', 'Mannheim', 'Upg', 'Eins', 'Upg Eins', 'DE89370400440532013000', '86095742719', true, null, false),
  ('99200000-0000-4000-8000-0000000000a2', 'Mannheim', 'Upg', 'Zwei', 'Upg Zwei', 'DE89370400440532013000', null, false, null, false);

insert into public.applicant_office_workflow (applicant_id, status) values
  ('99200000-0000-4000-8000-0000000000a2', 'exported');
insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
values ('99200000-0000-4000-8000-0000000000a2', 'PN-UPG3-2', 'candidate', '992000002', 100, 'Mannheim');

insert into public.applicant_submissions (id, applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version, evidence_level, snapshot_canonical, snapshot, snapshot_sha256)
select '99200000-0000-4000-8000-0000000000b2', '99200000-0000-4000-8000-0000000000a2', '2026-10-27 08:00:00+00', 'submission-snapshot/1', f.form_version, '2026-09-04-v1', 'confirmed',
       '{"schema":"submission-snapshot/1","upgrade":"test"}', '{"schema":"submission-snapshot/1","upgrade":"test"}'::jsonb,
       encode(sha256(convert_to('{"schema":"submission-snapshot/1","upgrade":"test"}', 'UTF8')), 'hex')
from public.onboarding_form_versions f where f.form_version = '2026-11-01-v3';

create table upgrade_check.rows_before (tbl text, k text, j jsonb);
insert into upgrade_check.rows_before select 'profiles', p.applicant_id::text, to_jsonb(p) from public.applicant_profiles p where p.applicant_id::text like '99200000-%';
insert into upgrade_check.rows_before select 'applicants', a.id::text, to_jsonb(a) from public.applicants a where a.id::text like '99200000-%';
insert into upgrade_check.rows_before select 'submissions', s.id::text, to_jsonb(s) from public.applicant_submissions s where s.id::text like '99200000-%';
insert into upgrade_check.rows_before select 'workflow', w.applicant_id::text, to_jsonb(w) from public.applicant_office_workflow w where w.applicant_id::text like '99200000-%';

-- every released catalog version, exactly as stored
create table upgrade_check.catalog_before as
  select form_version, catalog_canonical, catalog_jcs_sha256, legacy_bound from public.onboarding_form_versions;

-- what Office shows for the submitted applicant today (all columns of the existing RPC)
create table upgrade_check.detail_before as
  select to_jsonb(d) as j from public.office_get_applicant_detail_v2('99200000-0000-4000-8000-0000000000a2', 'Mannheim') d;

-- md5 of every public function, to prove exactly the intended ones changed
create table upgrade_check.defs_before as
  select p.proname::text as name, pg_get_function_identity_arguments(p.oid) as args, md5(pg_get_functiondef(p.oid)) as def_md5
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prokind = 'f';

grant usage, create on schema upgrade_check to postgres;
grant all on all tables in schema upgrade_check to postgres;
