#!/usr/bin/env bash
# Read-only deployment validation: the discovery timer must be the ONLY
# Zvoove scheduler on this host. Exits non-zero (and says why) if a retired
# Zvoove onboarding unit exists or is enabled/active, or if more than one
# Zvoove timer is enabled. Changes nothing.
set -uo pipefail

status=0
fail() { echo "FAIL: $*" >&2; status=1; }

for unit in powerpeople-zvoove-onboarding.timer powerpeople-zvoove-onboarding.service; do
  if systemctl list-unit-files "$unit" --no-legend 2>/dev/null | grep -q "$unit"; then
    fail "retired unit $unit is still installed — remove it (see deploy/systemd/README-zvoove-discovery.md)"
  fi
  state="$(systemctl is-enabled "$unit" 2>/dev/null || true)"
  case "$state" in
    enabled|enabled-runtime|static|linked|alias) fail "retired unit $unit is $state" ;;
  esac
done

if systemctl is-active --quiet powerpeople-zvoove-onboarding.timer 2>/dev/null; then
  fail "retired timer powerpeople-zvoove-onboarding.timer is active"
fi

enabled_zvoove_timers="$(systemctl list-unit-files 'powerpeople-zvoove-*.timer' --no-legend 2>/dev/null | awk '$2 == "enabled" { print $1 }')"
count="$(printf '%s' "$enabled_zvoove_timers" | grep -c . || true)"
if [ "$count" -gt 1 ]; then
  fail "more than one Zvoove timer is enabled: $(echo "$enabled_zvoove_timers" | tr '\n' ' ')"
fi

[ "$status" -eq 0 ] && echo "OK: discovery is the only Zvoove scheduler (enabled Zvoove timers: ${count})"
exit "$status"
