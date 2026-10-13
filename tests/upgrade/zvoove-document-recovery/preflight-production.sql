-- READ-ONLY pre-deployment check for 20261024090000_zvoove_document_export_recovery.sql
-- and 20261025090000_document_sides.sql. Run it against the PRODUCTION database
-- BEFORE applying the migrations; every query is a plain SELECT on the catalog or
-- on counts. Nothing here reads applicant data (no names, documents, IBANs,
-- storage paths, checksums or Zvoove identifiers).
--
--   ssh cedric@<host> 'docker exec -i \
--     -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000" \
--     supabase-db psql -U postgres -d postgres -X -At -v ON_ERROR_STOP=1 \
--     -c "begin read only" -f -' < tests/upgrade/zvoove-document-recovery/preflight-production.sql
--
-- The session is forced read-only, so a write would fail rather than run.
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

-- 8) Columns the new function bodies read. EXPECTED: 0 rows (nothing missing).
with req(t, c) as (values
  ('office_users','branch'), ('applicant_profiles','applicant_id'), ('applicant_profiles','branch'),
  ('zvoove_links','applicant_id'), ('zvoove_links','resource_type'), ('zvoove_links','zvoove_resource_id'), ('zvoove_links','export_claim_token'),
  ('applicant_zvoove_export_attempts','claim_token'), ('applicant_zvoove_export_attempts','scope'), ('applicant_zvoove_export_attempts','initiated_by'), ('applicant_zvoove_export_attempts','status'),
  ('applicant_zvoove_document_exports','created_at'), ('applicant_zvoove_document_exports','sha256_checksum'), ('applicant_zvoove_document_exports','document_route'), ('applicant_zvoove_document_exports','zvoove_contact_id'), ('applicant_zvoove_document_exports','zvoove_contact_db_id'),
  ('applicant_documents','requirement_id'), ('applicant_documents','document_type'), ('applicant_documents','status'),
  ('applicant_document_requirements','max_files'))
select r.t || '.' || r.c as missing_column
from req r left join information_schema.columns i
  on i.table_schema = 'public' and i.table_name = r.t and i.column_name = r.c
where i.column_name is null;

-- 9) Enum values the new function bodies compare against. EXPECTED: 0 rows.
select 'document_status_enum.' || v as missing_value
from unnest(array['pending_upload','uploaded','verified','rejected','superseded']) v
where not exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'document_status_enum' and e.enumlabel = v)
union all
select 'applicant_status_enum.' || v
from unnest(array['in_progress','submitted']) v
where not exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'applicant_status_enum' and e.enumlabel = v);

-- 10) Nothing else depends on the functions that are dropped and recreated (a hand-made view
--     or function would break). EXPECTED: 0 rows. Names only, no data.
select 'function ' || p.oid::regprocedure::text as depends_on_replaced
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname not in ('office_get_applicant_documents', 'prepare_document_upload', 'zvoove_export_record_document_result', 'zvoove_resolve_document_export_reconciliation')
  and (p.prosrc ilike '%office_get_applicant_documents%' or p.prosrc ilike '%prepare_document_upload(%'
       or p.prosrc ilike '%zvoove_export_record_document_result%' or p.prosrc ilike '%zvoove_resolve_document_export_reconciliation%')
union all
select 'view ' || schemaname || '.' || viewname from pg_views
where definition ilike '%office_get_applicant_documents%' or definition ilike '%prepare_document_upload%'
   or definition ilike '%zvoove_export_record_document_result%';

-- 11) Roles the grants name. EXPECTED: anon, authenticated, service_role.
select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role') order by 1;
