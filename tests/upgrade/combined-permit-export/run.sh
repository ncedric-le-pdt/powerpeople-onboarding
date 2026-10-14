#!/usr/bin/env bash
# True upgrade test for 20261029090000_combined_permit_export.sql.
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE
# 20261029090000 applied and nothing newer (through 20261028090000). Seeds
# production-shaped, synthetic data (a Vorseite already exported on its own
# before combined PDFs existed, an unexported pair, a Belehrung export, open
# export claims), snapshots it, applies the migration (one transaction), then
# verifies: every existing row is byte-for-byte unchanged; no export history is
# invented; the Office-visible export states are identical; exactly one function
# was replaced (the record function, with one extra optional parameter), exactly
# one changed (office_get_document_export_states) and nothing else; grants are
# unchanged in kind; old-style callers still work; a combined record writes one
# export row plus both sources; an invalid source list is refused; a replaced
# side makes the earlier combined export stale.
#
# Usage: tests/upgrade/combined-permit-export/run.sh <db-container>
# LOCAL DATABASES ONLY. Never point this at a production database.
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
case "$container" in
  supabase_db_*) ;;
  *) echo "refusing: '$container' is not a local supabase_db_* container"; exit 1 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
migrations="$here/../../../supabase/migrations"
# The seed writes rows directly (bypassing triggers/FKs, as a data restore would),
# which needs a superuser; the migration and the checks run as postgres.
psql_admin() { docker exec -i "$container" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select to_regclass('public.applicant_zvoove_document_export_sources') is null and exists (select 1 from information_schema.columns where table_name='applicant_documents' and column_name='side') and exists (select 1 from information_schema.columns where table_name='applicant_zvoove_document_exports' and column_name='failure_stage')")"
[ "$pre" = "t" ] || { echo "database is not at the expected pre-migration schema (needs 20261028090000, not 20261029090000)"; exit 1; }

echo "== seed historical data and snapshot"
psql_admin < "$here/seed.sql"

echo "== apply the migration (one transaction)"
psql_in -1 < "$migrations/20261029090000_combined_permit_export.sql"

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_admin -c "
  set session_replication_role = replica;
  delete from public.applicant_zvoove_document_export_sources where anchor_document_id in (select id from public.applicant_documents where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids));
  delete from public.applicant_zvoove_document_exports where applicant_document_id in (select id from public.applicant_documents where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids));
  delete from public.applicant_zvoove_export_attempts where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_documents where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_document_requirements where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.zvoove_links where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_office_workflow where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_profiles where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicants where id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  drop schema upgrade_check cascade;"
echo "done"
