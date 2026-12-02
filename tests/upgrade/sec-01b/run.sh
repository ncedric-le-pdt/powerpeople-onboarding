#!/usr/bin/env bash
# Upgrade test for 20261205090000_sec01b_privilege_hardening.sql, starting from production's privilege state.
#
# CI databases start without production's drift (the Supabase CLI revokes the legacy default privileges), so only this
# script exercises the real starting point: legacy default privileges, broad browser grants, and application objects
# owned by supabase_admin, which postgres cannot revoke.
#
# Prerequisite: a LOCAL Supabase database with every migration through 20261204091000 applied and nothing newer
# (`supabase db reset --version 20261204091000`). The script changes grants and creates two objects owned by
# supabase_admin; reset the database afterwards.
#
# Checks: the migration refuses the wrong role and refuses while supabase_admin-owned grants remain (and changes
# nothing then); the preflight prints the statements that fix this; after them the migration applies, twice; rows,
# function definitions, owners and service_role grants are unchanged; browser roles keep exactly the two staff
# self-reads; a new object created by postgres gets no browser privilege; the optional B2 closes the supabase_admin
# defaults. Also the drift-only case without foreign objects.
#
# Usage: tests/upgrade/sec-01b/run.sh <db-container>
# LOCAL DATABASES ONLY. Never point this at a production database.
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
case "$container" in
  supabase_db_*) ;;
  *) echo "refusing: '$container' is not a local supabase_db_* container"; exit 1 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../../.."
mig="$root/supabase/migrations/20261205090000_sec01b_privilege_hardening.sql"
psql_as() { local role="$1"; shift; docker exec -i "$container" psql -U "$role" -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"; }
pg() { psql_as postgres "$@"; }
admin() { psql_as supabase_admin "$@"; }
fail() { echo "UPGRADE TEST FAILED: $*"; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "== precondition: schema before SEC-01 B, nothing applied yet"
[ "$(pg -c "select max(version) from supabase_migrations.schema_migrations")" = "20261204091000" ] || fail "database is not at 20261204091000"

# Everything that must not change: rows, function definitions and owners, service_role grants, policies.
snapshot() {
  pg <<'SQL'
select 'rows ' || c.relname || ' ' || (xpath('/row/h/text()', query_to_xml(format(
         'select coalesce(md5(string_agg(t::text, chr(10) order by t::text)), %L) as h from public.%I t', 'empty', c.relname),
         false, true, '')))[1]::text
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname not like 'sec01b\_%' order by c.relname;
select 'function ' || p.oid::regprocedure || ' ' || pg_get_userbyid(p.proowner) || ' ' || md5(pg_get_functiondef(p.oid))
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and p.proname not like 'sec01b\_%' order by 1;
select 'service_role ' || c.relname || ' ' || x.privilege_type from pg_class c, aclexplode(c.relacl) x
  where c.relnamespace = 'public'::regnamespace and x.grantee = 'service_role'::regrole and c.relname not like 'sec01b\_%' order by 1;
select 'service_role fn ' || p.oid::regprocedure || ' ' || x.privilege_type from pg_proc p, aclexplode(p.proacl) x
  where p.pronamespace = 'public'::regnamespace and x.grantee = 'service_role'::regrole and p.proname not like 'sec01b\_%' order by 1;
select 'policy ' || tablename || ' ' || policyname || ' ' || coalesce(qual, '-') || ' ' || coalesce(with_check, '-')
  from pg_policies where schemaname = 'public' order by 1;
SQL
}
# The whole privilege state of the schema, to prove a refused run changes nothing.
all_privileges() {
  pg <<'SQL'
select 'rel ' || c.oid::regclass || ' ' || coalesce(c.relacl::text, '-') from pg_class c where c.relnamespace = 'public'::regnamespace order by 1;
select 'col ' || c.oid::regclass || '.' || t.attname || ' ' || t.attacl::text from pg_class c join pg_attribute t on t.attrelid = c.oid
  where c.relnamespace = 'public'::regnamespace and t.attacl is not null order by 1;
select 'fn ' || p.oid::regprocedure || ' ' || coalesce(p.proacl::text, '-') from pg_proc p where p.pronamespace = 'public'::regnamespace order by 1;
select 'default ' || pg_get_userbyid(defaclrole) || ' ' || defaclnamespace::regnamespace::text || ' ' || defaclobjtype::text || ' ' || defaclacl::text from pg_default_acl order by 1;
SQL
}
violations() { pg < "$here/assert.sql"; }
# Section 10 of the preflight: effective rights of service_role and of the owners of application objects.
effective() { pg < "$root/docs/sec-01b/preflight.sql" > "$tmp/pf" 2>&1 || { cat "$tmp/pf"; fail "preflight does not run"; }; sed -n '/^== 10\./,$p' "$tmp/pf" | tail -n +2; }
# Output goes to a file first: grep -q closing a pipe early would fail the writer under pipefail.
preflight_verdict() { pg < "$root/docs/sec-01b/preflight.sql" > "$tmp/preflight" 2>&1 || { cat "$tmp/preflight"; fail "preflight does not run"; }; grep -E '^(PASS|FAIL)\|' "$tmp/preflight" | cut -d'|' -f1,2; }
expect_error() { # expect_error <message fragment> <role>
  local fragment="$1" role="$2"
  if psql_as "$role" -1 < "$mig" > "$tmp/out" 2>&1; then fail "migration unexpectedly succeeded as $role"; fi
  grep -q -- "$fragment" "$tmp/out" || { cat "$tmp/out"; fail "expected error containing: $fragment"; }
}

echo "== recreate production's starting point"
pg -1 < "$here/drift.sql"
admin -1 < "$here/foreign.sql"
n="$(violations | wc -l | tr -d ' ')"
[ "$n" -gt 100 ] || fail "drift did not create the expected exposure ($n violations)"
echo "drifted: $n browser privileges found (this is what production looks like)"
snapshot > "$tmp/before"
all_privileges > "$tmp/priv-before"
effective > "$tmp/effective-baseline"   # taken once, before any owner statement
[ -s "$tmp/effective-baseline" ] || fail "no effective-rights baseline"

echo "== the migration refuses the wrong role"
expect_error "must run as postgres" supabase_admin
echo "PASS refused as supabase_admin"

echo "== the migration refuses while supabase_admin-owned grants remain, and changes nothing"
expect_error "browser grants that postgres cannot revoke" postgres
grep -q "sec01b_foreign_table" "$tmp/out" && grep -q "sec01b_foreign_function" "$tmp/out" || fail "the message does not name the foreign objects"
all_privileges > "$tmp/priv-refused"
diff "$tmp/priv-before" "$tmp/priv-refused" > /dev/null || fail "a refused run changed privileges"
echo "PASS refused, named the objects, nothing changed"

echo "== preflight: verdict FAIL and the statements to run as the owner"
[ "$(preflight_verdict | cut -d'|' -f1)" = FAIL ] || fail "preflight verdict is not FAIL"
# The statement block of section 1b, executed as the same read-only preflight would print it.
awk '/^\\echo .== 1b\./ {on=1; next} on && /^\\echo/ {exit} on && !/^--/ {print}' "$root/docs/sec-01b/preflight.sql" > "$tmp/gen.sql"
pg -F '|' < "$tmp/gen.sql" > "$tmp/statements"
[ -s "$tmp/statements" ] || fail "no statements generated"
[ "$(cut -d'|' -f1 "$tmp/statements" | sort -u)" = supabase_admin ] || fail "statements are not all attributed to supabase_admin"
grep -v 'sec01b_foreign' "$tmp/statements" && fail "a statement touches an object that is not foreign" || true
grep -q 'sec01b_foreign_quiet' "$tmp/statements" && fail "the preflight proposes to touch an object that carries no browser grant" || true
# The function that postgres could use only through PUBLIC gets an explicit grant first, and is flagged for service_role.
grep -q '^supabase_admin|grant execute on function public.sec01b_foreign_public_only() to postgres;||$' "$tmp/statements" || fail "no grant to postgres for the PUBLIC-only function"
grep -q 'revoke all on function public.sec01b_foreign_public_only().*|f|f$' "$tmp/statements" || fail "the PUBLIC-only function is not flagged postgres_keeps=f, service_role_keeps=f"
grep -q 'revoke all on function public.sec01b_foreign_function().*|t|t$' "$tmp/statements" || fail "the ordinary foreign function is not flagged as kept by both roles"
echo "PASS the owner statements grant postgres first where it relied on PUBLIC, and show what service_role keeps"
{ echo "set search_path = public, extensions;"; awk -F'|' '$1 == "supabase_admin" {print $2}' "$tmp/statements"; } > "$tmp/owner.sql"
echo "generated $(wc -l < "$tmp/owner.sql" | tr -d ' ') lines"
admin -1 < "$tmp/owner.sql"
effective > "$tmp/effective-after-owner"
diff "$tmp/effective-baseline" "$tmp/effective-after-owner" > "$tmp/effective-diff" || true
grep '^>' "$tmp/effective-diff" && fail "the owner statements gave a role a right it did not have" || true
lost="$(grep '^<' "$tmp/effective-diff" | sed 's/^< //' | sort)"
[ "$lost" = "function|sec01b_foreign_public_only()|service_role|execute" ] || fail "unexpected effective-rights change after the owner step: $lost"
echo "PASS after the owner step only the helper function lost a right, for service_role (intended); postgres lost nothing"
[ "$(preflight_verdict)" = "PASS|0" ] || fail "preflight verdict is not PASS after the owner statements"
echo "PASS owner statements applied, verdict PASS"

echo "== apply the migration (twice)"
pg -1 < "$mig"
pg -1 < "$mig"
snapshot > "$tmp/after"
diff "$tmp/before" "$tmp/after" || fail "rows, functions, owners, service_role grants or policies changed"
echo "PASS unchanged: $(wc -l < "$tmp/before" | tr -d ' ') entries (rows, function definitions and owners, service_role grants, policies)"
left="$(violations)"
[ -z "$left" ] || { echo "$left"; fail "browser privileges remain"; }
echo "PASS browser roles hold exactly the two staff self-reads (assert.sql: no violation)"
effective > "$tmp/effective-final"
[ "$(diff "$tmp/effective-baseline" "$tmp/effective-final" | grep '^[<>]' | sed 's/^[<>] //' | sort -u)" = "function|sec01b_foreign_public_only()|service_role|execute" ] || fail "effective rights changed beyond the helper function"
echo "PASS effective rights of postgres and service_role unchanged by the migration"

echo "== a new table, sequence and function created by postgres"
pg -c "create table public.sec01b_probe (id serial primary key); create function public.sec01b_probe_fn() returns int language sql as 'select 1'; revoke all on function public.sec01b_probe_fn() from public;" 
left="$(violations)"
[ -z "$left" ] || { echo "$left"; fail "a new object got a browser privilege"; }
pg -c "drop table public.sec01b_probe; drop function public.sec01b_probe_fn();"
echo "PASS no default privilege for browser roles"

echo "== drift only, no foreign objects (the direct path)"
admin -c "drop table public.sec01b_foreign_table, public.sec01b_foreign_quiet; drop function public.sec01b_foreign_function(), public.sec01b_foreign_public_only();"
pg -1 < "$here/drift.sql"
[ "$(violations | wc -l | tr -d ' ')" -gt 100 ] || fail "second drift did not apply"
[ "$(preflight_verdict)" = "PASS|0" ] || fail "verdict not PASS without foreign objects"
pg -1 < "$mig"
left="$(violations)"
[ -z "$left" ] || { echo "$left"; fail "browser privileges remain after the direct path"; }
echo "PASS applies directly as postgres"

echo "== B2: supabase_admin defaults"
# Without B2 a table that supabase_admin creates gets browser privileges from its default privileges alone.
admin -c "alter default privileges for role supabase_admin in schema public grant all on tables to anon, authenticated, service_role; create table public.sec01b_gap (id int);"
[ -n "$(violations | grep sec01b_gap)" ] || fail "supabase_admin default privileges did not expose a new object (gap not reproduced)"
admin -c "drop table public.sec01b_gap;"
admin -1 < "$root/docs/sec-01b/owner-b2-supabase-admin-defaults.sql"
admin -c "create table public.sec01b_probe2 (id serial primary key); create function public.sec01b_probe2_fn() returns int language sql as 'select 1'; revoke all on function public.sec01b_probe2_fn() from public;"
left="$(violations)"
[ -z "$left" ] || { echo "$left"; fail "B2 did not close the supabase_admin defaults"; }
admin -c "drop table public.sec01b_probe2; drop function public.sec01b_probe2_fn();"
echo "PASS B2 closes the supabase_admin defaults for new objects"

pg -c "drop view public.sec01b_drift_view; drop materialized view public.sec01b_drift_matview; drop procedure public.sec01b_drift_procedure(); drop table public.sec01b_drift_public_table;"
echo "ALL UPGRADE CHECKS PASSED"
