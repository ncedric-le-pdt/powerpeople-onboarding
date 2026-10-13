-- READ-ONLY baseline (Phase A) — counts and hashes only, no row data.
-- Hashes cover only the columns that exist BEFORE the migrations and only rows
-- created before the baseline instant printed below. They are kept PER ROW so the
-- postflight can separate rows changed by the migrations (a defect) from rows changed by
-- normal live use after the baseline (a review, an export, a recovery).
-- Save the whole output: it is the input of postflight-input.sh.
select 'baseline_instant' as k, to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as v;

-- 0) Is main's earlier work (PR #100, #101) already in the database?
select 'pr100_office_list_has_p_onboarding_view' as k,
       exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
               and p.proname = 'office_list_zvoove_invitations'
               and pg_get_function_arguments(p.oid) like '%p_onboarding_view%')::text as v
union all
select 'pr101_update_bank_details_has_validation',
       exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
               and p.proname = 'update_bank_details' and p.prosrc like '%invalid account holder%')::text
union all
select 'pr101_submit_has_validation',
       exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
               and p.proname = 'submit_applicant_onboarding' and p.prosrc like '%invalid iban%')::text;

-- 1) Export claims. EXPECTED: all zero.
select 'claims_held' as k, count(*)::text as v from public.zvoove_links where export_claim_token is not null
union all
select 'claims_held_last_10_min', count(*)::text from public.zvoove_links where export_claim_token is not null and export_claimed_at > now() - interval '10 minutes'
union all
select 'export_attempts_pending', count(*)::text from public.applicant_zvoove_export_attempts where status = 'pending';

-- 2) Counts.
select 'documents_' || status::text as k, count(*)::text as v from public.applicant_documents group by status
union all select 'document_exports_' || status, count(*)::text from public.applicant_zvoove_document_exports group by status
union all select 'attempts_' || scope || '_' || status, count(*)::text from public.applicant_zvoove_export_attempts group by scope, status
union all select 'uncertain_unresolved', count(*)::text from public.applicant_zvoove_document_exports where status = 'reconciliation_required' and reconciliation_resolved_at is null
order by 1;

-- 3) Per-row hashes of the pre-existing data (old columns only), one line per table:
--    "<id>:<md5>;<id>:<md5>;..."  — internal ids and hashes, no row content. The postflight compares
--    row by row, so a row changed by live use (a review, an export, a recovery) is told apart from a row
--    changed by the migration. Only rows created before the baseline instant are covered.
with cut as (select now() as t)
select 'documents_rows' as k, count(*)::text as v from public.applicant_documents d, cut where d.created_at < cut.t
union all
select 'document_exports_rows', count(*)::text from public.applicant_zvoove_document_exports e, cut where e.created_at < cut.t
union all
select 'attempts_rows', count(*)::text from public.applicant_zvoove_export_attempts a, cut where a.created_at < cut.t
union all
select 'doc_hashes', coalesce(string_agg(d.id::text || ':' || md5((to_jsonb(d) - 'side')::text), ';' order by d.id), '')
from public.applicant_documents d, cut where d.created_at < cut.t
union all
select 'export_hashes', coalesce(string_agg(e.id::text || ':' || md5((to_jsonb(e) - array['failure_stage','file_size_bytes','reconciliation_outcome'])::text), ';' order by e.id), '')
from public.applicant_zvoove_document_exports e, cut where e.created_at < cut.t
union all
select 'attempt_hashes', coalesce(string_agg(a.id::text || ':' || md5(to_jsonb(a)::text), ';' order by a.id), '')
from public.applicant_zvoove_export_attempts a, cut where a.created_at < cut.t;
