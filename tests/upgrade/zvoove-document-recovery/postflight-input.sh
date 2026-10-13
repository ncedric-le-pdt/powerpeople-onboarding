#!/usr/bin/env bash
# Builds the input stream for postflight-production.sql from the saved output of
# baseline-production.sql ("k = v" lines): psql \set lines followed by the postflight SQL.
# Prints nothing but SQL meta-commands and the script; it never connects anywhere.
#
#   tests/upgrade/zvoove-document-recovery/postflight-input.sh baseline.txt \
#     | ssh cedric@<host> 'docker exec -i -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000" \
#         supabase-db psql -U postgres -d postgres -X -At -F " = " -v ON_ERROR_STOP=1 -c "begin read only" -f -'
set -euo pipefail
baseline="${1:?path to the saved baseline-production.sql output}"
here="$(cd "$(dirname "$0")" && pwd)"
get() { grep "^$1 = " "$baseline" | head -n1 | sed "s/^$1 = //"; }
for key in baseline_instant documents_rows document_exports_rows attempts_rows doc_hashes export_hashes attempt_hashes; do
  value="$(get "$key" || true)"
  # hashes may legitimately be empty; counts and the instant must exist
  case "$key" in
    baseline_instant|documents_rows|document_exports_rows|attempts_rows) [ -n "$value" ] || { echo "missing $key in $baseline" >&2; exit 1; };;
  esac
  # only hex, digits, dashes, colons, semicolons, dots, T and Z can appear; refuse anything else before quoting
  if printf '%s' "$value" | grep -q "[^0-9a-fA-F:;.TZ-]"; then echo "unexpected characters in $key" >&2; exit 1; fi
  printf "\\\\set %s '%s'\n" "$key" "$value"
done
cat "$here/postflight-production.sql"
