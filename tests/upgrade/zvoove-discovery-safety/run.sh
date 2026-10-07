#!/usr/bin/env bash
# True upgrade test for the Zvoove discovery safety migration.
#
# Prerequisite: a LOCAL Supabase database that has every migration BEFORE
# 20261021100000_zvoove_discovery_safety.sql applied and nothing newer.
# Seeds production-shaped historical data with the pre-ticket schema/RPCs,
# snapshots it, applies the new migration, then verifies row-for-row
# survival, function signatures and grants.
#
# Usage: tests/upgrade/zvoove-discovery-safety/run.sh <db-container> [migration-file]
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
here="$(cd "$(dirname "$0")" && pwd)"
migration="${2:-$here/../../../supabase/migrations/20261021100000_zvoove_discovery_safety.sql}"
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-ticket schema"
pre="$(psql_in -At -c "select to_regclass('public.zvoove_discovery_state') is null")"
[ "$pre" = "t" ] || { echo "database already has the new schema; start from the pre-ticket migration set"; exit 1; }

echo "== seed historical data and snapshot"
psql_in < "$here/seed.sql"

echo "== apply migration"
psql_in -1 < "$migration"

echo "== verify"
if ! out="$(psql_in < "$here/verify.sql" 2>&1)"; then echo "$out"; echo "UPGRADE TEST FAILED"; exit 1; fi
echo "$out" | grep -E "PASS|ALL UPGRADE"

echo "== cleanup seeded data"
psql_in -c "
  delete from public.zvoove_inbound_candidates where zvoove_resource_id like '77000%';
  delete from public.applicants where id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids);
  drop schema upgrade_check cascade;"
echo "done"
