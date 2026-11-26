#!/usr/bin/env bash
# Upgrade test for 20261204090000_branch_hamburg.sql and 20261204091000_form_catalog_2026_12_04_v5.sql.
#
# Prerequisite: a LOCAL Supabase database with every migration through 20261130000000 applied and
# nothing newer (`supabase db reset --version 20261130000000`). Seeds synthetic applicants of the five
# earlier branches (seed.sql).
# Applies both migrations (one transaction each) and verifies that every existing row of every public
# table is unchanged, that functions, policies and grants are unchanged, that the enum only gained
# 'Hamburg' at the end, that catalog v1-v4 are byte-identical and v5 is the only addition, and that no
# Zvoove office is mapped to Hamburg.
#
# Usage: tests/upgrade/branch-hamburg/run.sh <db-container>
# LOCAL DATABASES ONLY. Never point this at a production database.
set -euo pipefail
container="${1:?db container name, e.g. supabase_db_<project>}"
case "$container" in
  supabase_db_*) ;;
  *) echo "refusing: '$container' is not a local supabase_db_* container"; exit 1 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
mig="$here/../../../supabase/migrations"
psql_in() { docker exec -i "$container" psql -U postgres -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"; }

echo "== precondition: database is at the pre-migration schema"
pre="$(psql_in -c "select not exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'branch_enum' and e.enumlabel = 'Hamburg') and not exists (select 1 from public.onboarding_form_versions where form_version = '2026-12-04-v5')")"
[ "$pre" = "t" ] || { echo "database already has this change"; exit 1; }

snapshot() {
  psql_in <<'SQL'
select 'rows ' || c.relname || ' ' || (xpath('/row/h/text()', query_to_xml(format(
         'select coalesce(md5(string_agg(t::text, chr(10) order by t::text)), %L) as h from public.%I t %s',
         'empty', c.relname,
         case when c.relname = 'onboarding_form_versions' then 'where form_version <> ''2026-12-04-v5''' else '' end),
         false, true, '')))[1]::text
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by c.relname;
select 'function ' || p.oid::regprocedure || ' ' || md5(pg_get_functiondef(p.oid)) || ' ' || coalesce(p.proacl::text, '-')
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' order by 1;
select 'policy ' || tablename || ' ' || policyname || ' ' || coalesce(qual, '-') || ' ' || coalesce(with_check, '-')
  from pg_policies where schemaname in ('public', 'storage') order by 1;
select 'grant ' || table_name || ' ' || grantee || ' ' || privilege_type
  from information_schema.role_table_grants where table_schema = 'public' order by 1;
select 'column-grant ' || table_name || '.' || column_name || ' ' || grantee || ' ' || privilege_type
  from information_schema.column_privileges where table_schema = 'public' order by 1;
SQL
}

enum_labels() { psql_in -c "select string_agg(enumlabel, ',' order by enumsortorder) from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'branch_enum'"; }

echo "== seed"
psql_in -1 < "$here/seed.sql"
[ "$(psql_in -c "select count(distinct branch) from public.applicant_profiles where first_name = 'Upgrade'")" = 5 ] || { echo "seed failed"; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
labels_before="$(enum_labels)"
snapshot > "$tmp/before"

echo "== apply the migrations (one transaction each)"
for file in 20261204090000_branch_hamburg.sql 20261204091000_form_catalog_2026_12_04_v5.sql; do
  psql_in -1 < "$mig/$file"
  echo "applied $file"
done

echo "== verify"
snapshot > "$tmp/after"
diff "$tmp/before" "$tmp/after" || { echo "UPGRADE TEST FAILED: existing rows or objects changed"; exit 1; }
echo "PASS existing rows, functions, policies and grants unchanged ($(wc -l < "$tmp/before" | tr -d ' ') entries)"
[ "$(enum_labels)" = "$labels_before,Hamburg" ] || { echo "UPGRADE TEST FAILED: enum labels $(enum_labels)"; exit 1; }
echo "PASS enum: $(enum_labels)"
checks="$(psql_in -c "select (select count(*) from public.onboarding_form_versions where form_version = '2026-12-04-v5' and not legacy_bound) = 1 and (select count(*) from public.zvoove_office_branches where branch = 'Hamburg') = 0")"
[ "$checks" = "t" ] || { echo "UPGRADE TEST FAILED: catalog v5 or Zvoove mapping"; exit 1; }
echo "PASS catalog v5 added, no Zvoove office mapped to Hamburg"
echo "ALL UPGRADE CHECKS PASSED"
