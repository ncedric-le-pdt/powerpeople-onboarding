-- READ-ONLY. Which of the two migrations are in this database, decided from the schema
-- (production has no migration ledger). Changes nothing; every statement is inside a read-only transaction.
--
--   docker exec -i supabase-db psql -U postgres -At -v ON_ERROR_STOP=1 < docs/rollout-lohn-archiv-failure-detail/migration-status.sql
--
-- Expected BEFORE the rollout: lohn functions f,f,f,f; lifecycle_v2_present t; failure_detail_column f;
--   record_rpc_overloads 1 with a signature that ends in "p_source_documents jsonb".
-- Expected AFTER the rollout:  lohn functions t,t,t,t; lifecycle_v2_present t; failure_detail_column t;
--   record_rpc_overloads 1 with a signature that ends in "p_source_documents jsonb, p_failure_detail text".
BEGIN READ ONLY;

\echo === 1) migration ledger (informational only; production normally has none)
SELECT CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NULL
            THEN 'no ledger table (expected in production)'
            ELSE 'ledger table EXISTS: ' || (SELECT string_agg(x.v, ', ' ORDER BY x.v)
                   FROM (SELECT (xpath('/row/version/text()', r))[1]::text AS v
                         FROM unnest(xpath('/table/row', query_to_xml(
                           'select version from supabase_migrations.schema_migrations where version >= ''20261120''', false, false, ''))) AS r) x)
       END AS ledger;

\echo === 2) 20261126090000_lohn_archive_views.sql (four functions)
SELECT f.name,
       EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = f.name) AS present
FROM (VALUES ('internal_lohn_archive_item'),
             ('lohn_list_archived_applicants'),
             ('lohn_get_archive_overview'),
             ('lohn_get_archived_applicant_detail')) AS f(name)
ORDER BY f.name;

\echo === 3) prerequisite: 20261125090000_applicant_lifecycle_v2.sql
SELECT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'internal_lifecycle_archive_days') AS lifecycle_v2_present;

\echo === 4) 20261126100000_zvoove_document_export_failure_detail.sql
SELECT EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'applicant_zvoove_document_exports' AND column_name = 'failure_detail') AS failure_detail_column,
       (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'zvoove_export_record_document_result') AS record_rpc_overloads,
       (SELECT string_agg(pg_get_function_identity_arguments(oid), ' | ') FROM pg_proc
         WHERE pronamespace = 'public'::regnamespace AND proname = 'zvoove_export_record_document_result') AS record_rpc_signature;

\echo === 5) who may execute (service_role only is expected for all five)
SELECT p.proname,
       has_function_privilege('service_role', p.oid, 'execute') AS service_role,
       has_function_privilege('anon', p.oid, 'execute') AS anon,
       has_function_privilege('authenticated', p.oid, 'execute') AS authenticated,
       pg_get_userbyid(p.proowner) AS owner
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND p.proname IN ('internal_lohn_archive_item', 'lohn_list_archived_applicants', 'lohn_get_archive_overview',
                    'lohn_get_archived_applicant_detail', 'zvoove_export_record_document_result')
ORDER BY p.proname;

\echo === 6) no export is claimed right now (both counts should be 0 before the rollout window)
SELECT (SELECT count(*) FROM public.zvoove_links WHERE export_claim_token IS NOT NULL) AS claimed_links,
       (SELECT count(*) FROM public.applicant_zvoove_export_attempts WHERE status IN ('pending', 'verification_failed')) AS open_attempts;

\echo === 7) lifecycle and retention switches (record before, compare after: they must not change)
SELECT key, value FROM public.applicant_lifecycle_settings ORDER BY key;

ROLLBACK;
