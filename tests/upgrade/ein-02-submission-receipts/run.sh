#!/usr/bin/env bash
# True upgrade test for 20261029090000_submission_receipts.sql and 20261030090000_receipt_rollout_erasure_history.sql (EIN-02).
#
# Prerequisite: a LOCAL Supabase database with every migration through
# 20261028090000_submit_v2_reviewed_bank_guard applied and nothing newer (for the sandbox stack:
# `supabase db reset --version 20261028090000`). Seeds production-shaped, synthetic data (an exported
# applicant with uncertain / successful document export evidence and an EIN-01B snapshot; a legacy
# submission without snapshot), snapshots it, applies the migration in ONE transaction, and verifies:
# every existing row survives unchanged; Office and Lohn see exactly what they saw before; no existing
# export / Lohn / evidence function changed by a single byte; the new objects exist with service_role
# only grants; the table is private and immutable once finalized; the bucket is private PDF-only; and
# nothing is backfilled for legacy submissions.
#
# Usage: tests/upgrade/ein-02-submission-receipts/run.sh <db-container>
# LOCAL DATABASES ONLY. Never point this at a production database.
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
case "$container" in
  supabase_db_*) ;;
  *) echo "refusing: '$container' is not a local supabase_db_* container"; exit 1 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
mig="$here/../../../supabase/migrations"
# The seed writes rows directly (bypassing triggers/FKs, as a data restore would) and needs a superuser;
# the migration and the checks run as the ordinary owner role.
psql_admin() { docker exec -i "$container" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-EIN-02 schema"
pre="$(psql_in -At -c "select to_regclass('public.submission_receipts') is null and exists (select 1 from public.onboarding_form_versions where form_version='2026-10-26-v2')")"
[ "$pre" = "t" ] || { echo "database is not at the expected pre-migration schema (needs 20261028090000, not 20261029090000)"; exit 1; }

echo "== seed historical data and snapshot"
psql_admin < "$here/seed.sql"

echo "== apply the migrations (one transaction each)"
for file in 20261029090000_submission_receipts.sql 20261030090000_receipt_rollout_erasure_history.sql; do
  psql_in -1 < "$mig/$file"
  echo "applied $file"
done

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_admin -c "
  set session_replication_role = replica;
  delete from public.submission_receipt_rollout; delete from public.submission_receipt_historical_authorizations where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.submission_receipts where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_zvoove_document_exports where applicant_document_id in (select id from public.applicant_documents where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids));
  delete from public.applicant_zvoove_export_attempts where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_submissions where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_documents where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_document_requirements where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.zvoove_links where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_office_workflow where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicant_profiles where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  delete from public.applicants where id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids);
  drop schema upgrade_check cascade;"
echo "done"
