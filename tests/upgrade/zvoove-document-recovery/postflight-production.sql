-- READ-ONLY post-migration verification for 20261024090000_zvoove_document_export_recovery.sql
-- and 20261025090000_document_sides.sql. Unlike preflight-production.sql (which requires the
-- migration-added objects to be ABSENT), this requires them to be PRESENT and the existing
-- document / export data to be unchanged. Every statement is a SELECT; output is check names,
-- PASS/FAIL and counts/hashes only (no applicant data).
--
-- The baseline comes from baseline-production.sql, run (and its output saved) before the migrations.
-- postflight-input.sh turns that saved output into psql \set lines and feeds this script:
--
--   tests/upgrade/zvoove-document-recovery/postflight-input.sh baseline.txt \
--     | ssh cedric@<host> 'docker exec -i -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000" \
--         supabase-db psql -U postgres -d postgres -X -At -F " = " -v ON_ERROR_STOP=1 -c "begin read only" -f -'
--
-- Live activity is expected and is NOT a failure: applicants upload, Office reviews, exports run. This
-- script compares ROW BY ROW against the baseline and classifies each difference:
--   * a pre-existing row that is gone                          -> FAIL
--   * a row whose old columns differ although it was NOT touched since the baseline
--     (documents: updated_at < baseline; exports: not resolved since; attempts: not resolved since)
--                                                              -> FAIL (the migration, or something else, changed it)
--   * a row changed after the baseline by normal use           -> informational count, not a failure
--   * rows created after the baseline                          -> informational count
-- EXPECTED: every line ends in "PASS". Any "FAIL" means stop and investigate.

-- 1) New columns and constraints exist.
select 'new columns present (4)' as check,
       case when count(*) = 4 then 'PASS' else 'FAIL (' || count(*) || ')' end as result
from information_schema.columns
where table_schema = 'public'
  and ((table_name = 'applicant_documents' and column_name = 'side')
    or (table_name = 'applicant_zvoove_document_exports' and column_name in ('failure_stage', 'file_size_bytes', 'reconciliation_outcome')))
union all
select 'new constraints present (5)',
       case when count(*) = 5 then 'PASS' else 'FAIL (' || count(*) || ')' end
from pg_constraint
where conname in ('applicant_documents_side_check',
                  'applicant_zvoove_document_exports_failure_stage_check',
                  'applicant_zvoove_document_exports_file_size_check',
                  'applicant_zvoove_document_exports_success_has_no_stage',
                  'applicant_zvoove_document_exports_reconciliation_outcome_check');

-- 2) New function signatures exist exactly once; the replaced old signatures are gone.
select 'function ' || s.sig || case when s.expected then ' present' else ' gone' end as check,
       case when (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.oid::regprocedure::text = s.sig) = (case when s.expected then 1 else 0 end)
            then 'PASS' else 'FAIL' end as result
from (values
  ('prepare_document_upload(uuid,uuid,text,text,bigint,uuid,text)', true),
  ('prepare_document_upload(uuid,uuid,text,text,bigint,uuid)', false),
  ('office_get_applicant_documents(uuid,branch_enum)', true),
  ('zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer)', true),
  ('zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer)', false),
  ('zvoove_resolve_document_export_by_evidence(uuid,uuid,uuid,text,text,text,text,uuid,text,text,integer,integer,integer)', true),
  ('set_document_side(uuid,uuid,text)', true),
  ('zvoove_resolve_document_export_reconciliation(uuid,uuid,text)', true)
) as s(sig, expected);

-- 3) Privileges: service_role only on the new/replaced functions; the old resolver is not callable.
select 'privileges ' || f as check,
       case when has_function_privilege('service_role', f, 'execute') = want_sr
             and not has_function_privilege('anon', f, 'execute')
             and not has_function_privilege('authenticated', f, 'execute')
            then 'PASS' else 'FAIL' end as result
from (values
  ('public.prepare_document_upload(uuid,uuid,text,text,bigint,uuid,text)', true),
  ('public.office_get_applicant_documents(uuid,branch_enum)', true),
  ('public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer)', true),
  ('public.zvoove_resolve_document_export_by_evidence(uuid,uuid,uuid,text,text,text,text,uuid,text,text,integer,integer,integer)', true),
  ('public.set_document_side(uuid,uuid,text)', true),
  ('public.zvoove_resolve_document_export_reconciliation(uuid,uuid,text)', false)
) as v(f, want_sr);

-- 4) New functions are SECURITY DEFINER with an empty search_path.
select 'security definer + empty search_path (4)' as check,
       case when count(*) = 4 then 'PASS' else 'FAIL (' || count(*) || ')' end as result
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('zvoove_resolve_document_export_by_evidence', 'set_document_side', 'prepare_document_upload', 'zvoove_export_record_document_result')
  and p.prosecdef and 'search_path=""' = any(p.proconfig);

-- 5) Existing data is preserved, compared row by row with the baseline.
with cut as (select :'baseline_instant'::timestamptz as t),
b_docs as (select split_part(x, ':', 1)::uuid as id, split_part(x, ':', 2) as h from unnest(string_to_array(:'doc_hashes', ';')) x where x <> ''),
c_docs as (select d.id, md5((to_jsonb(d) - 'side')::text) as h, d.updated_at from public.applicant_documents d, cut where d.created_at < cut.t),
b_exp as (select split_part(x, ':', 1)::uuid as id, split_part(x, ':', 2) as h from unnest(string_to_array(:'export_hashes', ';')) x where x <> ''),
c_exp as (select e.id, md5((to_jsonb(e) - array['failure_stage','file_size_bytes','reconciliation_outcome'])::text) as h, e.reconciliation_resolved_at as touched
          from public.applicant_zvoove_document_exports e, cut where e.created_at < cut.t),
b_att as (select split_part(x, ':', 1)::uuid as id, split_part(x, ':', 2) as h from unnest(string_to_array(:'attempt_hashes', ';')) x where x <> ''),
c_att as (select a.id, md5(to_jsonb(a)::text) as h, a.resolved_at as touched from public.applicant_zvoove_export_attempts a, cut where a.created_at < cut.t)
select 'documents: baseline row count matches' as check,
       case when (select count(*) from b_docs)::text = :'documents_rows' then 'PASS' else 'FAIL (baseline input inconsistent)' end as result
union all
select 'documents: no pre-existing row is missing',
       case when not exists (select 1 from b_docs b left join c_docs c using (id) where c.id is null) then 'PASS' else 'FAIL' end
union all
select 'documents: no untouched row differs from the baseline',
       case when not exists (select 1 from b_docs b join c_docs c using (id) cross join cut where b.h <> c.h and c.updated_at < cut.t) then 'PASS' else 'FAIL' end
union all
select 'documents: rows changed by live use since the baseline (informational)',
       (select count(*) from b_docs b join c_docs c using (id) where b.h <> c.h)::text
union all
select 'document exports: baseline row count matches',
       case when (select count(*) from b_exp)::text = :'document_exports_rows' then 'PASS' else 'FAIL (baseline input inconsistent)' end
union all
select 'document exports: no pre-existing row is missing',
       case when not exists (select 1 from b_exp b left join c_exp c using (id) where c.id is null) then 'PASS' else 'FAIL' end
union all
select 'document exports: no unresolved-since-baseline row differs from the baseline',
       case when not exists (select 1 from b_exp b join c_exp c using (id) cross join cut where b.h <> c.h and (c.touched is null or c.touched < cut.t)) then 'PASS' else 'FAIL' end
union all
select 'document exports: rows resolved by an Office recovery since the baseline (informational)',
       (select count(*) from b_exp b join c_exp c using (id) where b.h <> c.h)::text
union all
select 'export attempts: no pre-existing row is missing',
       case when not exists (select 1 from b_att b left join c_att c using (id) where c.id is null) then 'PASS' else 'FAIL' end
union all
select 'export attempts: no untouched row differs from the baseline',
       case when not exists (select 1 from b_att b join c_att c using (id) cross join cut where b.h <> c.h and (c.touched is null or c.touched < cut.t)) then 'PASS' else 'FAIL' end
union all
select 'rows created since the baseline: documents / exports / attempts (informational)',
       (select count(*) from public.applicant_documents d, cut where d.created_at >= cut.t)::text || ' / '
       || (select count(*) from public.applicant_zvoove_document_exports e, cut where e.created_at >= cut.t)::text || ' / '
       || (select count(*) from public.applicant_zvoove_export_attempts a, cut where a.created_at >= cut.t)::text;

-- 6) Old rows carry no new data (the new columns start NULL; nothing is labeled automatically).
--    Rows an applicant has labeled, or an Office user has recovered, since the baseline are excluded:
--    that is live use, not the migration.
with cut as (select :'baseline_instant'::timestamptz as t)
select 'documents from before the baseline have side NULL' as check,
       case when count(*) filter (where d.side is not null and d.updated_at < cut.t) = 0 then 'PASS' else 'FAIL' end as result
from public.applicant_documents d, cut where d.created_at < cut.t
union all
select 'exports from before the baseline have the new columns NULL',
       case when count(*) filter (where (e.failure_stage is not null or e.file_size_bytes is not null or e.reconciliation_outcome is not null) and (e.reconciliation_resolved_at is null or e.reconciliation_resolved_at < cut.t)) = 0 then 'PASS' else 'FAIL' end
from public.applicant_zvoove_document_exports e, cut where e.created_at < cut.t;

-- 7) The uncertain rows are still uncertain and still recoverable through the new path
--    (informational counts; unresolved = rows an Office user can now reconcile).
select 'uncertain rows still unresolved (informational)' as check,
       count(*)::text as result
from public.applicant_zvoove_document_exports
where status = 'reconciliation_required' and reconciliation_resolved_at is null;
