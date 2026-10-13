#!/usr/bin/env bash
# True upgrade test for the four EIN-01C migrations:
#   20261027090000_bank_identification_origin.sql
#   20261027091000_snapshot_builder_bank_support.sql
#   20261027092000_form_catalog_2026_10_26_v2.sql
#   20261028090000_submit_v2_reviewed_bank_guard.sql
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE 20261027090000
# applied and nothing newer (through 20261026100000_submit_creates_snapshot, i.e. BANK-02 and
# EIN-01B included). Seeds production-shaped, synthetic data, snapshots it, applies the three
# migrations (each in one transaction), then verifies: existing rows and EIN-01B evidence are
# byte-for-byte unchanged; no function was dropped; exactly the three reviewed function
# definitions changed (compared with the committed diffs) and exactly one function is new
# (service_role only); old-style callers (five-argument bank save and five-argument submit)
# still work; the bank identification gets its origin; a pre-BANK-02 draft is derived once and
# never overwritten; nothing is recomputed for existing snapshots.
#
# Usage: tests/upgrade/ein-01c-bank-evidence/run.sh <db-container>
# LOCAL DATABASES ONLY. Never point this at a production database.
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
case "$container" in
  supabase_db_*) ;;
  *) echo "refusing: '$container' is not a local supabase_db_* container"; exit 1 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
mig="$here/../../../supabase/migrations"
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
funcs=(update_bank_details internal_applicant_profiles_bank_binding internal_build_submission_snapshot)

dump_defs() {
  local dir="$1"; mkdir -p "$dir"
  for f in "${funcs[@]}"; do
    psql_in -At -c "select pg_get_functiondef(p.oid) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '$f'" > "$dir/$f.def"
    [ -s "$dir/$f.def" ] || { echo "function $f not found"; exit 1; }
  done
}

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select not exists (select 1 from information_schema.columns where table_name='applicant_profiles' and column_name='bank_identification_origin') and exists (select 1 from public.onboarding_form_versions where form_version='2026-10-26-v1') and not exists (select 1 from public.onboarding_form_versions where form_version='2026-10-26-v2')")"
[ "$pre" = "t" ] || { echo "database is not at the expected pre-migration schema (needs 20261026100000, not 20261027090000)"; exit 1; }

echo "== seed historical data and snapshot"
psql_in < "$here/seed.sql"
dump_defs "$tmp/before"

echo "== apply the four migrations (one transaction each)"
for file in 20261027090000_bank_identification_origin.sql 20261027091000_snapshot_builder_bank_support.sql 20261027092000_form_catalog_2026_10_26_v2.sql 20261028090000_submit_v2_reviewed_bank_guard.sql; do
  psql_in -1 < "$mig/$file"
  echo "applied $file"
done

dump_defs "$tmp/after"

echo "== the replaced functions differ from their pre-migration definition by EXACTLY the reviewed change"
# The complete `diff` output must equal the committed, reviewed expected-diffs/<function>.diff, so
# nothing else can change unnoticed. REGENERATE=1 rewrites the expected files (review before committing).
for f in "${funcs[@]}"; do
  diff "$tmp/before/$f.def" "$tmp/after/$f.def" > "$tmp/$f.diff" || true
  [ -s "$tmp/$f.diff" ] || { echo "FAIL: $f was not changed by the migrations"; exit 1; }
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
  delete from public.applicants where id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids union select app4 from upgrade_check.ids union select app5 from upgrade_check.ids);
  drop schema upgrade_check cascade;" >/dev/null
echo "done"
