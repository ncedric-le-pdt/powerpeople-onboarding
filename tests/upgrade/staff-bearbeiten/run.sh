#!/usr/bin/env bash
# True upgrade test for the staff Bearbeiten / Änderungsverlauf migration.
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE
# 20261022090000_staff_applicant_corrections.sql applied and nothing newer
# (the approved base: origin/main 5a5999eb127ffe3c8d548d8d6952ec40935726ed).
# Seeds production-shaped data with the pre-migration schema and RPCs
# (in-progress, submitted and exported applicants), snapshots it, applies the
# new migration, then verifies row-for-row survival, that the migration wrote
# nothing, that existing function signatures/grants are untouched, that the
# applicant-side T6/T7 protection still refuses a submitted applicant, and that
# the new staff functions work on the upgraded data.
#
# Usage: tests/upgrade/staff-bearbeiten/run.sh <db-container> [migration-file]
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
here="$(cd "$(dirname "$0")" && pwd)"
migration="${2:-$here/../../../supabase/migrations/20261022090000_staff_applicant_corrections.sql}"
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select to_regclass('public.applicant_change_events') is null")"
[ "$pre" = "t" ] || { echo "database already has the new schema; start from the pre-migration set"; exit 1; }

echo "== seed historical data and snapshot"
psql_in < "$here/seed.sql"

echo "== apply migration"
psql_in -1 < "$migration"

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_in -c "
  delete from public.applicants where id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids);
  delete from public.office_users where id = (select office_user from upgrade_check.ids);
  delete from public.lohn_users where id = (select lohn_user from upgrade_check.ids);
  delete from auth.users where id in (select office_user from upgrade_check.ids union select lohn_user from upgrade_check.ids);
  drop schema upgrade_check cascade;"
echo "done"
