-- Production-shaped data for the document-recovery / document-sides upgrade,
-- written with the PRE-ticket schema only, then snapshotted.
--   applicant A (exported, candidate target): an uncertain AE export exactly
--     like the incident's (HTTP 500, no file ids, no stage), a successful IS
--     export, a row released earlier by the old manual function, and two
--     older residence-permit files (no side).
--   applicant B (in_progress): for the old-signature prepare call afterwards.
\set ON_ERROR_STOP on
set session_replication_role = replica;

create schema if not exists upgrade_check;
drop table if exists upgrade_check.ids, upgrade_check.rows_before, upgrade_check.states_before;
create table upgrade_check.ids as select
  '99000000-0000-4000-8000-0000000000a1'::uuid as a1, '99000000-0000-4000-8000-0000000000a2'::uuid as a2;

insert into public.zvoove_office_branches (zvoove_office_id, branch) values (100, 'Mannheim') on conflict do nothing;

insert into public.applicants (id, email, resume_token_hash, status) values
  ('99000000-0000-4000-8000-0000000000a1', 'upg-a@example.invalid', 'upg-hash-a1', 'submitted'),
  ('99000000-0000-4000-8000-0000000000a2', 'upg-b@example.invalid', 'upg-hash-a2', 'in_progress');
insert into public.applicant_profiles (applicant_id, branch) values
  ('99000000-0000-4000-8000-0000000000a1', 'Mannheim'), ('99000000-0000-4000-8000-0000000000a2', 'Mannheim');
insert into public.applicant_office_workflow (applicant_id, status) values
  ('99000000-0000-4000-8000-0000000000a1', 'exported'), ('99000000-0000-4000-8000-0000000000a2', 'new');
insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
values ('99000000-0000-4000-8000-0000000000a1', 'PN-UPG-1', 'candidate', '990000001', 100, 'Mannheim');

insert into public.applicant_document_requirements (id, applicant_id, document_type, is_required, max_files) values
  ('99000000-0000-4000-8000-0000000000c1', '99000000-0000-4000-8000-0000000000a1', 'residence_permit', false, 2),
  ('99000000-0000-4000-8000-0000000000c2', '99000000-0000-4000-8000-0000000000a1', 'university_enrollment_certificate', false, 1),
  ('99000000-0000-4000-8000-0000000000c3', '99000000-0000-4000-8000-0000000000a1', 'infection_protection_instruction', true, 1),
  ('99000000-0000-4000-8000-0000000000c4', '99000000-0000-4000-8000-0000000000a2', 'residence_permit', false, 2);

insert into public.applicant_documents (id, applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status, uploaded_at, verified_at) values
  ('99000000-0000-4000-8000-0000000000d1', '99000000-0000-4000-8000-0000000000a1', '99000000-0000-4000-8000-0000000000c1', 'residence_permit', 'upg/d1.pdf', 'upg-d1.pdf', 'application/pdf', 10002671, 'verified', '2026-10-12 12:22:25', '2026-10-12 12:24:34'),
  ('99000000-0000-4000-8000-0000000000d2', '99000000-0000-4000-8000-0000000000a1', '99000000-0000-4000-8000-0000000000c1', 'residence_permit', 'upg/d2.pdf', 'upg-d2.pdf', 'application/pdf', 2048, 'uploaded', '2026-10-12 12:30:00', null),
  ('99000000-0000-4000-8000-0000000000d3', '99000000-0000-4000-8000-0000000000a1', '99000000-0000-4000-8000-0000000000c2', 'university_enrollment_certificate', 'upg/d3.pdf', 'upg-d3.pdf', 'application/pdf', 41056, 'verified', '2026-10-12 12:16:32', '2026-10-12 12:24:43'),
  ('99000000-0000-4000-8000-0000000000d4', '99000000-0000-4000-8000-0000000000a1', '99000000-0000-4000-8000-0000000000c3', 'infection_protection_instruction', 'upg/d4.pdf', 'upg-d4.pdf', 'application/pdf', 4096, 'verified', '2026-10-01 09:00:00', '2026-10-01 09:10:00');

insert into public.applicant_zvoove_export_attempts (id, applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, status, scope, created_at, resolved_at) values
  ('99000000-0000-4000-8000-0000000000e1', '99000000-0000-4000-8000-0000000000a1', 'PN-UPG-1', 'candidate', '990000001', 'partial_success', 'full', '2026-10-12 12:24:48', '2026-10-12 12:25:07'),
  ('99000000-0000-4000-8000-0000000000e2', '99000000-0000-4000-8000-0000000000a1', 'PN-UPG-1', 'candidate', '990000001', 'success', 'full', '2026-09-28 22:22:00', '2026-09-28 22:22:29');

insert into public.applicant_zvoove_document_exports
  (id, export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, error_code, error_http_status, created_at, resolved_at) values
  -- the incident's shape
  ('99000000-0000-4000-8000-0000000000f1', '99000000-0000-4000-8000-0000000000e1', '99000000-0000-4000-8000-0000000000d1', repeat('1', 64), 'candidate', '990000001', 'AE', 'reconciliation_required', 'server_error', 500, '2026-10-12 12:25:05.987', '2026-10-12 12:25:05.987'),
  ('99000000-0000-4000-8000-0000000000f2', '99000000-0000-4000-8000-0000000000e1', '99000000-0000-4000-8000-0000000000d3', repeat('2', 64), 'candidate', '990000001', 'IS', 'success', null, null, '2026-10-12 12:25:07.564', '2026-10-12 12:25:07.564');
-- a row released earlier by the old manual function (audit columns set, status failed)
insert into public.applicant_zvoove_document_exports
  (id, export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, error_code, error_http_status, created_at, resolved_at,
   reconciliation_resolved_at, reconciliation_note) values
  ('99000000-0000-4000-8000-0000000000f3', '99000000-0000-4000-8000-0000000000e2', '99000000-0000-4000-8000-0000000000d4', repeat('3', 64), 'candidate', '990000001', 'GB', 'failed', 'unexpected_status', 400, '2026-09-28 22:10:00', '2026-09-28 22:10:00',
   '2026-09-28 22:18:35', 'Zvoove GET bestätigt: keine Datei (upgrade test)');

-- snapshots
create table upgrade_check.rows_before (tbl text, k text, j jsonb);
insert into upgrade_check.rows_before select 'exports', e.id::text, to_jsonb(e) from public.applicant_zvoove_document_exports e where e.id::text like '99000000-%';
insert into upgrade_check.rows_before select 'documents', d.id::text, to_jsonb(d) from public.applicant_documents d where d.id::text like '99000000-%';
insert into upgrade_check.rows_before select 'attempts', a.id::text, to_jsonb(a) from public.applicant_zvoove_export_attempts a where a.id::text like '99000000-%';

create table upgrade_check.states_before as
  select document_id, export_state, target_resource_type
  from public.office_get_document_export_states('99000000-0000-4000-8000-0000000000a1', 'Mannheim');

-- the checks run as the ordinary database owner role
grant usage, create on schema upgrade_check to postgres;
grant all on all tables in schema upgrade_check to postgres;
