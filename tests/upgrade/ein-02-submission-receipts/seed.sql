-- Production-shaped data written with the PRE-EIN-02 schema only, then snapshotted.
--   applicant A (exported, candidate target, Lohn work item): documents with export evidence (an
--     uncertain AE row, a success, a released row), a submission snapshot, workflow 'exported'.
--   applicant B (submitted, no snapshot - a legacy submission before the evidence model).
\set ON_ERROR_STOP on
set session_replication_role = replica;

create schema if not exists upgrade_check;
drop table if exists upgrade_check.ids, upgrade_check.rows_before, upgrade_check.states_before, upgrade_check.defs_before, upgrade_check.lohn_before;
create table upgrade_check.ids as select
  '99100000-0000-4000-8000-0000000000a1'::uuid as a1, '99100000-0000-4000-8000-0000000000a2'::uuid as a2;

insert into public.zvoove_office_branches (zvoove_office_id, branch) values (100, 'Mannheim') on conflict do nothing;

insert into public.applicants (id, email, resume_token_hash, status, submitted_at) values
  ('99100000-0000-4000-8000-0000000000a1', 'upg2-a@example.invalid', 'upg2-hash-a1', 'submitted', '2026-10-27 08:00:00+00'),
  ('99100000-0000-4000-8000-0000000000a2', 'upg2-b@example.invalid', 'upg2-hash-a2', 'submitted', '2026-09-01 08:00:00+00');
insert into public.applicant_profiles (applicant_id, branch, first_name, last_name) values
  ('99100000-0000-4000-8000-0000000000a1', 'Mannheim', 'Upg', 'Eins'), ('99100000-0000-4000-8000-0000000000a2', 'Mannheim', 'Upg', 'Zwei');
insert into public.applicant_office_workflow (applicant_id, status) values
  ('99100000-0000-4000-8000-0000000000a1', 'exported'), ('99100000-0000-4000-8000-0000000000a2', 'export_ready');
insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
values ('99100000-0000-4000-8000-0000000000a1', 'PN-UPG2-1', 'candidate', '991000001', 100, 'Mannheim');

insert into public.applicant_document_requirements (id, applicant_id, document_type, is_required, max_files) values
  ('99100000-0000-4000-8000-0000000000c1', '99100000-0000-4000-8000-0000000000a1', 'residence_permit', false, 2),
  ('99100000-0000-4000-8000-0000000000c3', '99100000-0000-4000-8000-0000000000a1', 'infection_protection_instruction', true, 1);

insert into public.applicant_documents (id, applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status, uploaded_at, verified_at) values
  ('99100000-0000-4000-8000-0000000000d1', '99100000-0000-4000-8000-0000000000a1', '99100000-0000-4000-8000-0000000000c1', 'residence_permit', 'upg2/d1.pdf', 'upg2-d1.pdf', 'application/pdf', 10002671, 'verified', '2026-10-12 12:22:25', '2026-10-12 12:24:34'),
  ('99100000-0000-4000-8000-0000000000d4', '99100000-0000-4000-8000-0000000000a1', '99100000-0000-4000-8000-0000000000c3', 'infection_protection_instruction', 'upg2/d4.pdf', 'upg2-d4.pdf', 'application/pdf', 4096, 'verified', '2026-10-01 09:00:00', '2026-10-01 09:10:00');

insert into public.applicant_zvoove_export_attempts (id, applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, status, scope, created_at, resolved_at) values
  ('99100000-0000-4000-8000-0000000000e1', '99100000-0000-4000-8000-0000000000a1', 'PN-UPG2-1', 'candidate', '991000001', 'partial_success', 'full', '2026-10-12 12:24:48', '2026-10-12 12:25:07');

insert into public.applicant_zvoove_document_exports
  (id, export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, error_code, error_http_status, created_at, resolved_at) values
  ('99100000-0000-4000-8000-0000000000f1', '99100000-0000-4000-8000-0000000000e1', '99100000-0000-4000-8000-0000000000d1', repeat('1', 64), 'candidate', '991000001', 'AE', 'reconciliation_required', 'server_error', 500, '2026-10-12 12:25:05.987', '2026-10-12 12:25:05.987'),
  ('99100000-0000-4000-8000-0000000000f2', '99100000-0000-4000-8000-0000000000e1', '99100000-0000-4000-8000-0000000000d4', repeat('2', 64), 'candidate', '991000001', 'GB', 'success', null, null, '2026-10-12 12:25:07.564', '2026-10-12 12:25:07.564');

-- an EIN-01B submission snapshot (minimal but valid for the table's checks)
insert into public.applicant_submissions (id, applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version, evidence_level, snapshot_canonical, snapshot, snapshot_sha256)
select '99100000-0000-4000-8000-0000000000b1', '99100000-0000-4000-8000-0000000000a1', '2026-10-27 08:00:00+00', 'submission-snapshot/1', f.form_version, '2026-09-04-v1', 'confirmed',
       '{"schema":"submission-snapshot/1","upgrade":"test"}', '{"schema":"submission-snapshot/1","upgrade":"test"}'::jsonb,
       encode(sha256(convert_to('{"schema":"submission-snapshot/1","upgrade":"test"}', 'UTF8')), 'hex')
from public.onboarding_form_versions f where f.form_version = '2026-10-26-v2';

create table upgrade_check.rows_before (tbl text, k text, j jsonb);
insert into upgrade_check.rows_before select 'exports', e.id::text, to_jsonb(e) from public.applicant_zvoove_document_exports e where e.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'documents', d.id::text, to_jsonb(d) from public.applicant_documents d where d.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'attempts', a.id::text, to_jsonb(a) from public.applicant_zvoove_export_attempts a where a.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'submissions', s.id::text, to_jsonb(s) from public.applicant_submissions s where s.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'applicants', a.id::text, to_jsonb(a) from public.applicants a where a.id::text like '99100000-%';

create table upgrade_check.states_before as
  select document_id, export_state, target_resource_type
  from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a1', 'Mannheim');

-- definitions of every EXISTING function this migration must leave untouched
create table upgrade_check.defs_before as
  select p.proname::text as name, pg_get_function_identity_arguments(p.oid) as args, md5(pg_get_functiondef(p.oid)) as def_md5
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.proname in ('zvoove_export_record_document_result', 'zvoove_resolve_document_export_by_evidence',
                      'zvoove_resolve_document_export_reconciliation', 'office_get_document_export_states',
                      'office_get_applicant_documents', 'lohn_get_applicant_review', 'lohn_get_review_documents',
                      'lohn_get_document_storage_path', 'internal_lohn_review_states',
                      'get_applicant_submission_for_receipt', 'submit_applicant_onboarding_v2',
                      'guard_submission_evidence_immutable');

-- what Lohn sees for the branch (state counts and document counts)
create table upgrade_check.lohn_before as
  select s.applicant_id, s.state, s.new_document_count from public.internal_lohn_review_states('Mannheim') s
  where s.applicant_id::text like '99100000-%';

grant usage, create on schema upgrade_check to postgres;
grant all on all tables in schema upgrade_check to postgres;
