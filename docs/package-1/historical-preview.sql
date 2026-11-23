-- Package 1: read-only preview of what the Office lifecycle would do to existing data.
-- Counts only, no applicant data, no writes. Safe to run in production AFTER the migration
-- 20261121090000_office_activity_archive_lifecycle.sql is applied (it is not applied by this file):
--   docker exec -i supabase-db psql -U postgres -v ON_ERROR_STOP=1 < historical-preview.sql
select jsonb_pretty(public.internal_office_lifecycle_preview(now(), null));
-- Keys: exported, eligible (applicants the job would archive), excluded_open_work (unresolved document issue or open information request; checked after the inactivity window), already_archived, excluded_recent_activity, excluded_export_in_flight,
-- excluded_export_not_current (data changed after the last covering export, or not provable), ambiguous_activity, with_unresolved_document_issues, eligible_with_unresolved_document_issues,
-- would_enter_retention_handoff, archived_total, inactivity_days, retention_days.
select key, value from public.applicant_lifecycle_settings
where key in ('auto_archive_enabled', 'office_inactivity_archive_days', 'retention_handoff_enabled',
              'retention_handoff_days', 'retention_deletion_enabled') order by key;
