#!/usr/bin/env bash
# True upgrade test for 20261025100000_bank_identification.sql (BANK-02).
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE
# 20261025100000 applied and nothing newer (through 20261025090000_document_sides).
# Seeds production-shaped, synthetic data, snapshots it, applies the migration in
# one transaction, then verifies: existing rows are unchanged (profiles gained
# seven NULL columns, nothing backfilled); no function was dropped except the
# replaced update_bank_details signature, and every other function keeps flags,
# owner and privileges; the new functions are service_role only; legacy rows
# read as "never determined"; an old-style caller still works; the identification
# is bound to the IBAN; the BANK-01 and lifecycle rules are untouched.
#
# Usage: tests/upgrade/bank-identification/run.sh <db-container> [migration-file]
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
here="$(cd "$(dirname "$0")" && pwd)"
migration="${2:-$here/../../../supabase/migrations/20261025100000_bank_identification.sql}"
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select not exists (select 1 from information_schema.columns where table_name='applicant_profiles' and column_name='bank_lookup_status') and exists (select 1 from information_schema.columns where table_name='applicant_documents' and column_name='side')")"
[ "$pre" = "t" ] || { echo "database is not at the expected pre-migration schema (needs 20261025090000, not 20261025100000)"; exit 1; }

echo "== seed historical data and snapshot"
psql_in < "$here/seed.sql"

echo "== apply migration (single transaction)"
psql_in -1 < "$migration"

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_in -c "
  set session_replication_role = replica;
  delete from public.applicants where id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids union select app4 from upgrade_check.ids);
  drop schema upgrade_check cascade;" >/dev/null
echo "done"
