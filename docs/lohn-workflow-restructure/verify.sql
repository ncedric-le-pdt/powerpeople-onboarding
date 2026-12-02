-- Read-only checks after applying 20261206090000_lohn_nachreichung_offen_and_archive_rule.sql. Counts only.
begin transaction isolation level repeatable read read only;

\echo '== 1. properties (all owner postgres, security definer except the trigger function, search_path=""; privileges as listed)'
select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef as secdef, array_to_string(p.proconfig, ',') as config,
       p.proacl::text as privileges, md5(pg_get_functiondef(p.oid)) as fingerprint
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('internal_lohn_outstanding_rows', 'internal_lohn_work_states', 'internal_lohn_completed_since', 'trg_lohn_archive_clock',
    'internal_applicants_due_for_auto_archive', 'lohn_get_review_counts', 'lohn_list_reviews', 'lohn_list_outstanding_requirements',
    'lohn_resolve_outstanding_requirement', 'lohn_close_information_request', 'information_request_lookup', 'information_request_submit_answer',
    'office_complete_document_requirement', 'office_set_document_not_required')
order by 1;
\echo 'expected privileges: internal_* and trg_*  {postgres=X/postgres}; lohn_*, information_request_*, office_*  {postgres=X/postgres,service_role=X/postgres}'

\echo '== 2. settings: auto_archive_enabled, lifecycle_routing_enabled, retention_handoff_enabled, retention_deletion_enabled must equal the preflight values'
select key, value from public.applicant_lifecycle_settings order by key;

\echo '== 3. ADM-01 intact: both document actions still demand an Administrator (expect two rows, true)'
select p.proname, p.prosrc like '%internal_office_actor_is_admin%' as admin_only
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname in ('office_complete_document_requirement', 'office_set_document_not_required') order by 1;

\echo '== 4. the archive clock trigger exists on applicant_archives (expect 1)'
select count(*) from pg_trigger t where t.tgname = 'trg_lohn_archive_clock' and t.tgrelid = 'public.applicant_archives'::regclass and not t.tgisinternal;

\echo '== 5. Lohn queues per branch (new definition; archived applicants excluded)'
select b.b as branch, s.state, count(*) as applicants, coalesce(sum(s.outstanding_count), 0) as outstanding_items
from (select b from unnest(enum_range(null::public.branch_enum)) b) b
cross join lateral public.internal_lohn_work_states(b.b) s
group by 1, 2 order by 1, 2;

\echo '== 6. archived applicants still in an active Lohn queue (expect 0 rows)'
select s.state, count(*) from (select b from unnest(enum_range(null::public.branch_enum)) b) b
cross join lateral public.internal_lohn_work_states(b.b) s
where exists (select 1 from public.applicant_archives ar where ar.applicant_id = s.applicant_id) group by 1;

\echo '== 7. due for automatic archiving: now (expect 0: the rule is floored at the migration time) and in 5 days + 1 minute'
select (select count(*) from public.internal_applicants_due_for_auto_archive(now(), public.internal_lifecycle_archive_days())) as due_now,
       (select count(*) from public.internal_applicants_due_for_auto_archive(now() + interval '5 days 1 minute', public.internal_lifecycle_archive_days())) as due_in_five_days;

\echo '== 8. nothing was written to applicant data by the release: archive rows / stages unchanged in number (compare with the preview, section 6)'
select ar.lifecycle_stage, count(*) from public.applicant_archives ar group by 1 order by 1;
rollback;
