#!/usr/bin/env bash
# READ-ONLY check, run on the Ubuntu server BEFORE live Belehrungen
# invitations are enabled. It changes no configuration: it inspects the
# configuration nginx is actually running with and proves with a canary
# request that an invitation token is not written to any access log.
#
#   sudo deploy/nginx/verify-belehrungen-log-redaction.sh https://bewerberbogen.power-people.eu
#
# Exit code 0 = every check passed, 1 = at least one failed.
set -u
BASE="${1:?usage: $0 https://<app-host>}"
CANARY="REDACTION-CHECK-$(date +%s)-$RANDOM"
fail=0
pass() { echo "PASS  $*"; }
bad()  { echo "FAIL  $*"; fail=1; }

CONF="$(nginx -T 2>/dev/null)" || { echo "cannot run nginx -T (need root?)"; exit 1; }

# 1) the redacting format exists
grep -q 'log_format[[:space:]]\+pp_redacted' <<<"$CONF" && pass "log_format pp_redacted is loaded" || bad "log_format pp_redacted is not in the running configuration"
grep -q 'map[[:space:]]\+\$request_uri[[:space:]]\+\$pp_log_uri' <<<"$CONF" && pass "the \$pp_log_uri map is loaded" || bad "the \$pp_log_uri map is not in the running configuration"

# 2) every access_log that can see this app uses it (none may use combined/main or a format with the raw URI)
echo "access_log directives in the running configuration:"
grep -n 'access_log' <<<"$CONF" | sed 's/^/      /'
if grep -E 'access_log[[:space:]]+[^;]*;' <<<"$CONF" | grep -v -E 'access_log[[:space:]]+off|pp_redacted' | grep -q .; then
  bad "an access_log uses another format (see above): its server block must not serve /belehrungen/"
else
  pass "no access_log with another format"
fi

# 3) the app's server block does not log the referrer or raw URI in a custom format
if grep -E 'log_format' <<<"$CONF" | grep -v pp_redacted | grep -E '\$request[^_]|\$request_uri|\$uri|\$http_referer' | grep -q .; then
  echo "NOTE  other log formats contain the raw request line; fine only if no server block that serves /belehrungen/ uses them"
fi

# 4) canary: request a fake token and make sure it appears in NO log file
curl -s -o /dev/null "$BASE/belehrungen/start/$CANARY"
sleep 1
hits=0
for f in $(grep -h -E '^[[:space:]]*(access_log|error_log)[[:space:]]+/' <<<"$CONF" | awk '{print $2}' | tr -d ';' | sort -u) /var/log/nginx/*.log; do
  [ -r "$f" ] && c=$(grep -c "$CANARY" "$f" 2>/dev/null) && [ "${c:-0}" -gt 0 ] && { bad "canary token found in $f ($c lines)"; hits=1; }
done
[ "$hits" -eq 0 ] && pass "canary token is in no nginx access or error log"
grep -h '/belehrungen/start/\[redacted\]' /var/log/nginx/*.log 2>/dev/null | tail -1 | sed 's/^/      last logged line: /'

# 5) journald of the app (next start does not log requests; confirm)
if command -v journalctl >/dev/null && journalctl -u powerpeople-onboarding.service --since "-2 min" --no-pager 2>/dev/null | grep -q "$CANARY"; then
  bad "canary token found in the application's journal"
else
  pass "canary token is not in the application journal"
fi

echo
[ "$fail" -eq 0 ] && echo "ALL CHECKS PASSED" || echo "CHECKS FAILED: do not enable live invitations"
exit "$fail"
