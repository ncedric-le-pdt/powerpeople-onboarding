#!/usr/bin/env bash
# ADM-01: creates one NEW Administrator account (sign-in plus role). Run on the server, in a terminal, by the
# owner, after the migration and the new application are in place. See docs/adm-01/provisioning.md.
#
# The password and the application key are never passed as command arguments, printed or written to disk.
#
# Optional environment: ENV_FILE (default: .env.local of this checkout), DB_CONTAINER (default: supabase-db).
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
env_file="${ENV_FILE:-$root/.env.local}"
db_container="${DB_CONTAINER:-supabase-db}"

fail() { echo "ERROR: $*" >&2; exit 1; }

env_value() {
  sed -n "s/^$1=//p" "$env_file" | tail -n 1 | tr -d '\r' | sed -E "s/^\"(.*)\"$/\1/; s/^'(.*)'$/\1/"
}

sql() {
  docker exec -i "$db_container" psql -U postgres -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"
}

[ -r "$env_file" ] || fail "cannot read $env_file"
api_url="$(env_value SUPABASE_INTERNAL_URL)"
[ -n "$api_url" ] || api_url="$(env_value NEXT_PUBLIC_SUPABASE_URL)"
secret_key="$(env_value SUPABASE_SECRET_KEY)"
[ -n "$secret_key" ] || fail "SUPABASE_SECRET_KEY is missing in $env_file"
case "$api_url" in
  http://127.0.0.1:* | http://localhost:*) ;;
  *) fail "the API address must be the local gateway (SUPABASE_INTERNAL_URL=http://127.0.0.1:<port>)" ;;
esac

# Check the schema before anything is created.
has_role="$(sql <<'SQL'
select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'office_users' and column_name = 'role';
SQL
)"
[ "$has_role" = 1 ] || fail "the ADM-01 migration is not applied to $db_container; nothing was created"

read -r -p 'New e-mail address (not an existing Office or Lohn account): ' admin_email
read -r -p 'Full name: ' admin_name
read -r -s -p 'Password (from the password manager): ' admin_password; echo
read -r -s -p 'Repeat password: ' admin_password_repeat; echo
[ -n "$admin_email" ] && [ -n "${admin_name// /}" ] || fail "e-mail and name are required; nothing was created"
[ "$admin_password" = "$admin_password_repeat" ] || fail "the passwords differ; nothing was created"
[ "${#admin_password}" -ge 16 ] || fail "use at least 16 characters; nothing was created"

# 1. The sign-in. An address that already exists is refused by Auth.
response="$(
  ADMIN_EMAIL="$admin_email" ADMIN_PASSWORD="$admin_password" python3 -I -c 'import json, os; print(json.dumps({"email": os.environ["ADMIN_EMAIL"], "password": os.environ["ADMIN_PASSWORD"], "email_confirm": True}))' |
    curl -sS --max-time 30 "$api_url/auth/v1/admin/users" \
      -H @<(printf 'apikey: %s\nAuthorization: Bearer %s\nContent-Type: application/json\n' "$secret_key" "$secret_key") \
      --data-binary @-
)"
unset admin_password admin_password_repeat secret_key
admin_id="$(printf '%s' "$response" | python3 -I -c 'import json, sys, uuid
try:
    body = json.load(sys.stdin)
    print(uuid.UUID(body["id"]))
except Exception:
    sys.exit(1)')" || fail "the sign-in was not created. Auth answered: $(printf '%s' "$response" | head -c 300)"

# 2. The role. Only the database owner can write an Administrator row. An existing staff account is never converted.
result="$(sql -v admin_id="$admin_id" -v admin_name="$admin_name" <<'SQL'
begin;
insert into public.office_users (id, full_name, role, branch)
select :'admin_id'::uuid, :'admin_name', 'admin', null
where not exists (select 1 from public.office_users o where o.id = :'admin_id'::uuid)
  and not exists (select 1 from public.lohn_users l where l.id = :'admin_id'::uuid);
select role || '|' || coalesce(branch::text, '') || '|' || coalesce(deactivated_at::text, '')
from public.office_users where id = :'admin_id'::uuid;
commit;
SQL
)" || fail "the role was not granted. The sign-in $admin_id exists without any access; delete it in Auth before retrying"
[ "$result" = 'admin||' ] || fail "unexpected account state '$result' for $admin_id; check it before use"

echo "Administrator created: $admin_id"
echo "Next: sign in at /office/login, choose a branch, check the header selector, sign out."
