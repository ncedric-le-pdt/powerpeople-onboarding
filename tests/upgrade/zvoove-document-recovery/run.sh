#!/usr/bin/env bash
# True upgrade test for 20261024090000_zvoove_document_export_recovery.sql and
# 20261025090000_document_sides.sql.
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE
# 20261024090000 applied and nothing newer. Seeds production-shaped data
# (an uncertain AE export like the incident's, a success, a row released by
# the old manual function, older permit files without a side), snapshots it,
# applies both migrations, then verifies row-for-row survival, unchanged
# Office-visible export states, function signatures, grants, and that the
# old function is disabled.
#
# Usage: tests/upgrade/zvoove-document-recovery/run.sh <db-container>
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
here="$(cd "$(dirname "$0")" && pwd)"
migrations="$here/../../../supabase/migrations"
# The seed writes rows directly (bypassing triggers/FKs, as a data restore
# would), which needs a superuser; migrations and checks run as postgres.
psql_admin() { docker exec -i "$container" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-ticket schema"
pre="$(psql_in -At -c "select not exists (select 1 from information_schema.columns where table_name='applicant_documents' and column_name='side') and not exists (select 1 from information_schema.columns where table_name='applicant_zvoove_document_exports' and column_name='failure_stage')")"
[ "$pre" = "t" ] || { echo "database already has the new schema; start from the pre-ticket migration set"; exit 1; }

echo "== seed historical data and snapshot"
psql_admin < "$here/seed.sql"

echo "== apply migrations"
psql_in -1 < "$migrations/20261024090000_zvoove_document_export_recovery.sql"
psql_in -1 < "$migrations/20261025090000_document_sides.sql"

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_admin -c "
  set session_replication_role = replica;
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
