-- Production-shaped data for the combined-permit-export upgrade, written with the
-- PRE-migration schema only (through 20261028090000), then snapshotted.
--   applicant A (exported, candidate target): a Vorseite and a Rückseite of the
--     Aufenthaltstitel, both verified. The Vorseite was exported on its own BEFORE
--     combined PDFs existed (success, AE); the Rückseite was not. Plus a verified,
--     exported Belehrung (GB) and an older permit file without a side.
--   applicant B (exported, candidate target): Vorseite + Rückseite of the
--     Arbeitserlaubnis, both verified, nothing exported yet; an open export claim,
--     for the new combined call afterwards.
--   Both applicants have an open (pending) export claim, so the record function can
--   be called as the application does.
\set ON_ERROR_STOP on
set session_replication_role = replica;

create schema if not exists upgrade_check;
drop table if exists upgrade_check.ids, upgrade_check.rows_before, upgrade_check.states_before, upgrade_check.funcs_before;
create table upgrade_check.ids as select
  '99100000-0000-4000-8000-0000000000a1'::uuid as a1, '99100000-0000-4000-8000-0000000000a2'::uuid as a2;

insert into public.zvoove_office_branches (zvoove_office_id, branch) values (100, 'Mannheim') on conflict do nothing;

insert into public.applicants (id, email, resume_token_hash, status) values
  ('99100000-0000-4000-8000-0000000000a1', 'upg-combined-a@example.invalid', 'upg-combined-hash-a1', 'submitted'),
  ('99100000-0000-4000-8000-0000000000a2', 'upg-combined-b@example.invalid', 'upg-combined-hash-a2', 'submitted');
insert into public.applicant_profiles (applicant_id, branch) values
  ('99100000-0000-4000-8000-0000000000a1', 'Mannheim'), ('99100000-0000-4000-8000-0000000000a2', 'Mannheim');
insert into public.applicant_office_workflow (applicant_id, status) values
  ('99100000-0000-4000-8000-0000000000a1', 'exported'), ('99100000-0000-4000-8000-0000000000a2', 'exported');
insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch, export_claim_token, export_claimed_at) values
  ('99100000-0000-4000-8000-0000000000a1', 'PN-UPGC-1', 'candidate', '991000001', 100, 'Mannheim', '99100000-0000-4000-8000-000000000c01', now()),
  ('99100000-0000-4000-8000-0000000000a2', 'PN-UPGC-2', 'candidate', '991000002', 100, 'Mannheim', '99100000-0000-4000-8000-000000000c02', now());

insert into public.applicant_document_requirements (id, applicant_id, document_type, is_required, max_files) values
  ('99100000-0000-4000-8000-0000000000b1', '99100000-0000-4000-8000-0000000000a1', 'residence_permit', false, 2),
  ('99100000-0000-4000-8000-0000000000b2', '99100000-0000-4000-8000-0000000000a1', 'infection_protection_instruction', true, 1),
  ('99100000-0000-4000-8000-0000000000b3', '99100000-0000-4000-8000-0000000000a2', 'work_permit', false, 2);

insert into public.applicant_documents (id, applicant_id, requirement_id, document_type, side, storage_path, original_filename, mime_type, file_size, status, uploaded_at, verified_at) values
  ('99100000-0000-4000-8000-0000000000d1', '99100000-0000-4000-8000-0000000000a1', '99100000-0000-4000-8000-0000000000b1', 'residence_permit', 'front', 'upgc/d1.pdf', 'upgc-d1.pdf', 'application/pdf', 5000, 'verified', '2026-10-26 10:00:00', '2026-10-26 10:30:00'),
  ('99100000-0000-4000-8000-0000000000d2', '99100000-0000-4000-8000-0000000000a1', '99100000-0000-4000-8000-0000000000b1', 'residence_permit', 'back', 'upgc/d2.jpg', 'upgc-d2.jpg', 'image/jpeg', 6000, 'verified', '2026-10-26 10:01:00', '2026-10-26 10:31:00'),
  ('99100000-0000-4000-8000-0000000000d3', '99100000-0000-4000-8000-0000000000a1', '99100000-0000-4000-8000-0000000000b1', 'residence_permit', null, 'upgc/d3.pdf', 'upgc-d3.pdf', 'application/pdf', 7000, 'rejected', '2026-10-01 10:00:00', null),
  ('99100000-0000-4000-8000-0000000000d4', '99100000-0000-4000-8000-0000000000a1', '99100000-0000-4000-8000-0000000000b2', 'infection_protection_instruction', null, 'upgc/d4.pdf', 'upgc-d4.pdf', 'application/pdf', 4096, 'verified', '2026-10-01 09:00:00', '2026-10-01 09:10:00'),
  ('99100000-0000-4000-8000-0000000000d5', '99100000-0000-4000-8000-0000000000a2', '99100000-0000-4000-8000-0000000000b3', 'work_permit', 'front', 'upgc/d5.png', 'upgc-d5.png', 'image/png', 3000, 'verified', '2026-10-27 08:00:00', '2026-10-27 08:10:00'),
  ('99100000-0000-4000-8000-0000000000d6', '99100000-0000-4000-8000-0000000000a2', '99100000-0000-4000-8000-0000000000b3', 'work_permit', 'back', 'upgc/d6.png', 'upgc-d6.png', 'image/png', 3100, 'verified', '2026-10-27 08:01:00', '2026-10-27 08:11:00');

insert into public.applicant_zvoove_export_attempts (id, applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, status, scope, claim_token, created_at, resolved_at) values
  ('99100000-0000-4000-8000-0000000000e1', '99100000-0000-4000-8000-0000000000a1', 'PN-UPGC-1', 'candidate', '991000001', 'success', 'full', null, '2026-10-26 11:00:00', '2026-10-26 11:00:20'),
  ('99100000-0000-4000-8000-0000000000e2', '99100000-0000-4000-8000-0000000000a1', 'PN-UPGC-1', 'candidate', null, 'pending', 'documents_only', '99100000-0000-4000-8000-000000000c01', now(), null),
  ('99100000-0000-4000-8000-0000000000e3', '99100000-0000-4000-8000-0000000000a2', 'PN-UPGC-2', 'candidate', null, 'pending', 'documents_only', '99100000-0000-4000-8000-000000000c02', now(), null);

insert into public.applicant_zvoove_document_exports
  (id, export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id, status, created_at, resolved_at) values
  -- the Vorseite was sent on its own, before combined PDFs existed
  ('99100000-0000-4000-8000-0000000000f1', '99100000-0000-4000-8000-0000000000e1', '99100000-0000-4000-8000-0000000000d1', repeat('1', 64), 'candidate', '991000001', 'AE', 11, 11, 1, 'success', '2026-10-26 11:00:10', '2026-10-26 11:00:10'),
  ('99100000-0000-4000-8000-0000000000f2', '99100000-0000-4000-8000-0000000000e1', '99100000-0000-4000-8000-0000000000d4', repeat('2', 64), 'candidate', '991000001', 'GB', 12, 12, 1, 'success', '2026-10-26 11:00:15', '2026-10-26 11:00:15');

-- snapshots
create table upgrade_check.rows_before (tbl text, k text, j jsonb);
insert into upgrade_check.rows_before select 'exports', e.id::text, to_jsonb(e) from public.applicant_zvoove_document_exports e where e.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'documents', d.id::text, to_jsonb(d) from public.applicant_documents d where d.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'attempts', a.id::text, to_jsonb(a) from public.applicant_zvoove_export_attempts a where a.id::text like '99100000-%';
insert into upgrade_check.rows_before select 'links', l.id::text, to_jsonb(l) from public.zvoove_links l where l.applicant_id::text like '99100000-%';

create table upgrade_check.states_before as
  select document_id, export_state, target_resource_type
  from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a1', 'Mannheim')
  union all
  select document_id, export_state, target_resource_type
  from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a2', 'Mannheim');

create table upgrade_check.funcs_before as
  select p.oid::regprocedure::text as sig, md5(pg_get_functiondef(p.oid)) as def_md5
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f';

-- the checks run as the ordinary database owner role
grant usage, create on schema upgrade_check to postgres;
grant all on all tables in schema upgrade_check to postgres;
