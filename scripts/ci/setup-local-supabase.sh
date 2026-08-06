#!/usr/bin/env bash
set -euo pipefail

# CI-only helper (Ticket 5.12.6). Starts the local Supabase stack and
# writes .env.test.local from that same local stack's own status
# output — never from a hosted/linked project, and never from
# repository secrets. This is the exact same contract a developer
# follows locally per .env.example (`supabase start` then `supabase
# status`), just performed non-interactively so CI jobs don't need a
# committed credentials file.
#
# IMPORTANT, confirmed by direct testing against the CLI version this
# repo uses (2.111.0), not assumed: on a genuine cold start, `supabase
# start` prints a human-readable summary table to STDOUT containing
# every local secret in cleartext (Publishable/Secret keys, the S3
# protocol secret) — `--output json` does NOT suppress this table, it
# only affects `supabase status`. Left unhandled, that table would
# appear unmasked in the GitHub Actions job log (masking only affects
# log lines from the point a `::add-mask::` directive is registered
# onward, never retroactively, and this table prints before any value
# is even known to this script). So `supabase start`'s stdout is
# redirected away entirely, on both the success and failure path —
# never captured into a variable, never echoed, never `cat`. Its
# stderr (progress lines like "Starting containers...", the "Local
# dev security notice", and any real Docker/health-check error text)
# is safe and is left flowing to the job log normally for debugging.
# The actual values are obtained afterward from a separate `supabase
# status -o env` call, whose stdout is a plain `KEY="value"` list with
# no such table — confirmed the same way — and every secret read from
# it is masked immediately, before any other processing.
#
# These specific keys only ever grant access to this job's own
# throwaway local Postgres/Storage containers (destroyed with the
# runner at the end of the job either way), but that's not a reason to
# be careless with them in a shared log.
#
# Usage: scripts/ci/setup-local-supabase.sh
# Must be run from the repository root (uses the checked-in
# supabase/config.toml relative to the current directory).

echo "Starting local Supabase stack..."
if ! supabase start >/tmp/supabase-start.stdout; then
  echo "::error::supabase start failed — see the stderr output above for details."
  exit 1
fi

status_env="$(supabase status -o env)"

get_value() {
  local key="$1"
  printf '%s\n' "$status_env" | grep "^${key}=" | head -n1 | cut -d '=' -f2- | tr -d '"'
}

api_url="$(get_value API_URL)"
db_url="$(get_value DB_URL)"
secret_key="$(get_value SECRET_KEY)"
publishable_key="$(get_value PUBLISHABLE_KEY)"

# Mask before anything else touches these values.
echo "::add-mask::${secret_key}"
echo "::add-mask::${publishable_key}"

# Fail closed: refuse to write a config file whose values aren't
# obviously local. This is defense in depth, not a replacement for
# tests/helpers/environment.ts's own localhost-only guard (that guard
# still runs at test time regardless of what this script produces) —
# it just fails the setup step itself, immediately, with a clear
# reason, if the local stack ever reported something unexpected.
is_local() {
  case "$1" in
    *127.0.0.1*|*localhost*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ -z "$api_url" ] || ! is_local "$api_url"; then
  echo "::error::supabase status did not report a local API_URL — refusing to write .env.test.local"
  exit 1
fi

if [ -z "$db_url" ] || ! is_local "$db_url"; then
  echo "::error::supabase status did not report a local DB_URL — refusing to write .env.test.local"
  exit 1
fi

if [ -z "$secret_key" ] || [ -z "$publishable_key" ]; then
  echo "::error::supabase status did not return SECRET_KEY/PUBLISHABLE_KEY — cannot write .env.test.local"
  exit 1
fi

cat > .env.test.local <<EOF
TEST_ENVIRONMENT=true
TEST_SUPABASE_URL=${api_url}
TEST_SUPABASE_ANON_KEY=${publishable_key}
TEST_SUPABASE_SERVICE_ROLE_KEY=${secret_key}
TEST_DATABASE_URL=${db_url}
EOF

echo ".env.test.local written for the local Supabase stack (values masked above, never printed in full)."
