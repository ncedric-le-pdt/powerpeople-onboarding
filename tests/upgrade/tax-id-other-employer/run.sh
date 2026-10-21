#!/usr/bin/env bash
# True upgrade test for 20261105090000_tax_id_provided_to_other_employer.sql (compatibility),
# 20261105100000_form_catalog_2026_11_05_v4.sql and 20261105110000_questionnaire_submit_gates.sql (gate activation).
#
# Prerequisite: a LOCAL Supabase database with every migration through 20261104090000 applied and
# nothing newer (for the sandbox stack: `supabase db reset --version 20261104090000`). Seeds
# production-shaped, synthetic historical data (an in-progress applicant with bank details, a
# submitted applicant with a submission snapshot that is also exported), snapshots it, applies both
# migrations (one transaction each) and verifies: every existing row survives unchanged and the new
# columns are NULL everywhere (nothing is backfilled, nothing becomes Nein); catalog versions v1-v3 are
# byte-identical and v4 is added; exactly the intended functions changed and no overload of them is
# left behind; privileges; a historical submitted applicant still replays its submission and is
# served by the Office RPC with an unanswered (NULL) answer.
#
# Usage: tests/upgrade/tax-id-other-employer/run.sh <db-container>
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
# the migrations and the checks run as the ordinary owner role.
psql_admin() { docker exec -i "$container" psql -U supabase_admin -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select not exists (select 1 from information_schema.columns where table_name='applicant_profiles' and column_name='tax_id_provided_to_other_employer') and exists (select 1 from public.onboarding_form_versions where form_version='2026-11-01-v3') and not exists (select 1 from public.onboarding_form_versions where form_version='2026-11-05-v4')")"
[ "$pre" = "t" ] || { echo "database is not at the expected pre-migration schema (needs 20261104090000, not 20261105090000)"; exit 1; }

echo "== seed historical data and snapshot"
psql_admin < "$here/seed.sql"

echo "== apply the migrations (one transaction each)"
for file in 20261105090000_tax_id_provided_to_other_employer.sql 20261105100000_form_catalog_2026_11_05_v4.sql; do
  psql_in -1 < "$mig/$file"
  echo "applied $file"
done

echo "== verify stage 1: schema/application compatibility, gates NOT yet active"
if ! out="$(psql_in < "$here/verify-stage1.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED (stage 1)"; exit 1; fi
echo "$out" | grep -E "PASS|STAGE"

echo "== activate the submission gates"
psql_in -1 < "$mig/20261105110000_questionnaire_submit_gates.sql"
echo "applied 20261105110000_questionnaire_submit_gates.sql"

echo "== verify stage 2: gates active"
if ! out="$(psql_in < "$here/verify-stage2.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED (stage 2)"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_admin -c "
  set session_replication_role = replica;
  delete from public.applicant_submissions where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids union select a3 from upgrade_check.ids union select a4 from upgrade_check.ids);
  delete from public.zvoove_links where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids union select a3 from upgrade_check.ids union select a4 from upgrade_check.ids);
  delete from public.applicant_office_workflow where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids union select a3 from upgrade_check.ids union select a4 from upgrade_check.ids);
  delete from public.applicant_profiles where applicant_id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids union select a3 from upgrade_check.ids union select a4 from upgrade_check.ids);
  delete from public.applicants where id in (select a1 from upgrade_check.ids union select a2 from upgrade_check.ids union select a3 from upgrade_check.ids union select a4 from upgrade_check.ids);
  drop schema upgrade_check cascade;"
echo "done"
