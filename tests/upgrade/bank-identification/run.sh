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
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
funcs=(update_bank_details staff_update_applicant_profile)

dump_defs() {
  local dir="$1"; mkdir -p "$dir"
  for f in "${funcs[@]}"; do
    # exactly one definition per function at each point in time
    psql_in -At -c "select pg_get_functiondef(p.oid) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '$f'" > "$dir/$f.def"
    [ -s "$dir/$f.def" ] || { echo "function $f not found"; exit 1; }
  done
}

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select not exists (select 1 from information_schema.columns where table_name='applicant_profiles' and column_name='bank_lookup_status') and exists (select 1 from information_schema.columns where table_name='applicant_documents' and column_name='side')")"
[ "$pre" = "t" ] || { echo "database is not at the expected pre-migration schema (needs 20261025090000, not 20261025100000)"; exit 1; }

echo "== seed historical data and snapshot"
psql_in < "$here/seed.sql"
dump_defs "$tmp/before"

echo "== apply migration (single transaction)"
psql_in -1 < "$migration"

dump_defs "$tmp/after"

echo "== the replaced functions differ from their pre-migration definition by EXACTLY the reviewed change"
# The complete `diff` output (hunk positions AND every added/removed line) must equal the committed,
# reviewed expected-diffs/<function>.diff, so nothing else can change unnoticed and a moved or smuggled
# block fails. REGENERATE=1 rewrites the expected files (review them before committing).
for f in "${funcs[@]}"; do
  diff "$tmp/before/$f.def" "$tmp/after/$f.def" > "$tmp/$f.diff" || true
  [ -s "$tmp/$f.diff" ] || { echo "FAIL: $f was not changed by the migration"; exit 1; }
  if [ "${REGENERATE:-}" = "1" ]; then mkdir -p "$here/expected-diffs"; cp "$tmp/$f.diff" "$here/expected-diffs/$f.diff"; echo "regenerated expected-diffs/$f.diff"; fi
  if ! diff -u "$here/expected-diffs/$f.diff" "$tmp/$f.diff"; then
    echo "FAIL: $f differs from the reviewed change (expected-diffs/$f.diff vs actual, shown above)"; exit 1
  fi
  echo "PASS: $f differs from the pre-migration definition by exactly the reviewed change ($(grep -c '^>' "$tmp/$f.diff") added, $(grep -c '^<' "$tmp/$f.diff") removed lines)"
done

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_in -c "
  set session_replication_role = replica;
  delete from public.applicants where id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids union select app4 from upgrade_check.ids);
  drop schema upgrade_check cascade;" >/dev/null
echo "done"
