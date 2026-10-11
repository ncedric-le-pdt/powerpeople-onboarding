#!/usr/bin/env bash
# True upgrade test for the BANK-01 migration (mandatory account holder and
# valid IBAN in update_bank_details, submit_applicant_onboarding and
# staff_update_applicant_profile).
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE
# 20261023090000_bank_details_validation.sql applied and nothing newer, e.g.
#   supabase db reset --version 20261022100000
# Seeds production-shaped, synthetic data (a valid draft, legacy-invalid
# drafts, a submitted applicant with legacy-invalid bank data, a bare draft),
# snapshots it, applies the migration, then verifies:
#   - the migration wrote nothing (row-for-row identical, no backfill);
#   - for each replaced function, the before/after FUNCTION DIFF equals the
#     committed, reviewed diff in expected-diffs/ exactly (position and every
#     line), so nothing else can change unnoticed;
#   - signatures, SECURITY DEFINER, search_path and privileges are identical and
#     no function was added or dropped;
#   - drafts stay accessible, the new rules apply, and valid flows still work.
#
# Usage: tests/upgrade/bank-validation/run.sh <db-container> [migration-file]
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
here="$(cd "$(dirname "$0")" && pwd)"
migration="${2:-$here/../../../supabase/migrations/20261023090000_bank_details_validation.sql}"
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
funcs=(update_bank_details submit_applicant_onboarding staff_update_applicant_profile)

dump_defs() {
  local dir="$1"; mkdir -p "$dir"
  for f in "${funcs[@]}"; do
    psql_in -At -c "select pg_get_functiondef(p.oid) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '$f'" > "$dir/$f.def"
    [ -s "$dir/$f.def" ] || { echo "function $f not found"; exit 1; }
  done
}

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -At -c "select pg_get_functiondef(p.oid) !~ 'BANK-01' from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'update_bank_details'")"
[ "$pre" = "t" ] || { echo "database already has the BANK-01 migration; start from the pre-migration set"; exit 1; }

echo "== seed historical data and snapshot"
psql_in < "$here/seed.sql"
dump_defs "$tmp/before"

echo "== apply migration"
psql_in -1 < "$migration"
dump_defs "$tmp/after"

echo "== function diffs are EXACTLY the reviewed ones"
# Each replaced function must differ from its pre-migration definition by the
# reviewed change and nothing else: the complete `diff` output (hunk positions
# AND every added/removed line) is compared with the committed
# expected-diffs/<function>.diff. Generic lines such as "end if;" or "then"
# therefore cannot be smuggled in, and a block moved to another position (which
# would change the error precedence) fails on its hunk header. Review those
# files together with the migration; regenerate them only deliberately, from a
# database at the pre-migration schema (diff <before.def> <after.def>).
for f in "${funcs[@]}"; do
  diff "$tmp/before/$f.def" "$tmp/after/$f.def" > "$tmp/$f.diff" || true
  [ -s "$tmp/$f.diff" ] || { echo "FAIL: $f was not changed by the migration"; exit 1; }
  if ! diff -u "$here/expected-diffs/$f.diff" "$tmp/$f.diff"; then
    echo "FAIL: $f differs from the reviewed change (expected-diffs/$f.diff vs actual, shown above)"; exit 1
  fi
  echo "PASS: $f differs from the pre-migration definition by exactly the reviewed change ($(grep -c '^>' "$tmp/$f.diff") added, $(grep -c '^<' "$tmp/$f.diff") removed line(s))"
done

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_in -c "
  delete from public.applicants where id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids union select app4 from upgrade_check.ids union select app5 from upgrade_check.ids);
  delete from public.office_users where id = (select office_user from upgrade_check.ids);
  delete from auth.users where id = (select office_user from upgrade_check.ids);
  drop schema upgrade_check cascade;"
echo "done"
