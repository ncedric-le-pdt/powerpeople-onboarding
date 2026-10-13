-- READ-ONLY pre-deployment check for 20261024090000_zvoove_document_export_recovery.sql
-- and 20261025090000_document_sides.sql. Run it against the PRODUCTION database
-- BEFORE applying the migrations; every query is a plain SELECT on the catalog or
-- on counts. Nothing here reads applicant data (no names, documents, IBANs,
-- storage paths, checksums or Zvoove identifiers).
--
--   docker exec -i supabase-db psql -U postgres -d postgres -X -At \
--     -c 'begin read only' -f - < preflight-production.sql
--
-- Each block states the EXPECTED result. Any difference means the migration set
-- would not apply cleanly (or not behave as tested): STOP and investigate.

-- 1) The functions the migrations DROP or REPLACE must exist with exactly these
--    signatures (each must appear exactly once):
--      public.office_get_applicant_documents(uuid,branch_enum)
--      public.prepare_document_upload(uuid,uuid,text,text,bigint,uuid)
--      public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer)
--      public.zvoove_resolve_document_export_reconciliation(uuid,uuid,text)
select p.oid::regprocedure::text as signature
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('office_get_applicant_documents', 'prepare_document_upload',
                    'zvoove_export_record_document_result', 'zvoove_resolve_document_export_reconciliation')
order by 1;

-- 2) Functions the NEW code calls (must already exist; migrations do not create them):
--      applicant_has_open_document_request(uuid,uuid)
--      internal_document_lohn_rejected(uuid)
--      is_retired_document_type(text)
--      confirm_document_replacement(uuid,uuid,uuid)
--      office_get_document_export_states(uuid,branch_enum)
--      zvoove_export_acquire_claim(uuid,branch_enum,uuid,text)
--      zvoove_export_finalize_attempt(uuid,text,text,text[],text,text)
select p.oid::regprocedure::text as signature
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('applicant_has_open_document_request', 'internal_document_lohn_rejected', 'is_retired_document_type',
                    'confirm_document_replacement', 'office_get_document_export_states', 'zvoove_export_acquire_claim',
                    'zvoove_export_finalize_attempt')
order by 1;

-- 3) Nothing the migrations add may exist yet. EXPECTED: 0 rows.
select 'column ' || table_name || '.' || column_name as already_present
from information_schema.columns
where table_schema = 'public'
  and ((table_name = 'applicant_documents' and column_name = 'side')
    or (table_name = 'applicant_zvoove_document_exports' and column_name in ('failure_stage', 'file_size_bytes', 'reconciliation_outcome')))
union all
select 'function ' || p.oid::regprocedure::text
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('zvoove_resolve_document_export_by_evidence', 'set_document_side')
union all
select 'constraint ' || conname
from pg_constraint
where conname in ('applicant_documents_side_check',
                  'applicant_zvoove_document_exports_failure_stage_check',
                  'applicant_zvoove_document_exports_file_size_check',
                  'applicant_zvoove_document_exports_success_has_no_stage',
                  'applicant_zvoove_document_exports_reconciliation_outcome_check');

-- 4) Columns the migrations rely on (must exist). EXPECTED: 3 rows.
select column_name from information_schema.columns
where table_schema = 'public' and table_name = 'applicant_zvoove_document_exports'
  and column_name in ('error_http_status', 'reconciliation_resolved_at', 'reconciliation_note')
order by 1;

-- 5) Existing rows must satisfy the new constraints (all new columns start NULL, so
--    this is a sanity check on shape only). EXPECTED: 0.
select count(*) as unresolved_but_marked_resolved
from public.applicant_zvoove_document_exports
where reconciliation_resolved_at is not null and status <> 'failed';

-- 6) Volume (sizes the brief lock taken by ADD COLUMN / ADD CONSTRAINT). Informational.
select (select count(*) from public.applicant_documents) as documents,
       (select count(*) from public.applicant_zvoove_document_exports) as document_exports,
       (select count(*) from public.applicant_zvoove_document_exports where status = 'reconciliation_required' and reconciliation_resolved_at is null) as uncertain_rows;

-- 7) Privileges before the change (informational). service_role must be able to execute
--    the functions being replaced today.
select 'record_document_result' as fn,
       has_function_privilege('service_role', 'public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer)', 'execute') as service_role_can_execute;
