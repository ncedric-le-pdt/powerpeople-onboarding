import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";

const SCRIPT = join(__dirname, "../../../deploy/systemd/verify-zvoove-timers.sh");

// A stand-in `systemctl` driven by environment variables, so the real script
// runs unmodified against simulated hosts. Never touches a real systemd.
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
cmd="$1"; shift
case "$cmd" in
  list-unit-files)
    unit="$1"
    case "$unit" in
      "powerpeople-zvoove-onboarding.timer"|"powerpeople-zvoove-onboarding.service")
        [ "$FAKE_LEGACY_INSTALLED" = "1" ] && echo "$unit  \${FAKE_LEGACY_STATE:-disabled}  enabled" ;;
      "powerpeople-zvoove-*.timer")
        for t in $FAKE_ENABLED_TIMERS; do echo "$t enabled enabled"; done ;;
    esac ;;
  is-enabled)
    unit="$1"
    if [ "$FAKE_LEGACY_INSTALLED" = "1" ] && [[ "$unit" == powerpeople-zvoove-onboarding.* ]]; then echo "\${FAKE_LEGACY_STATE:-disabled}"; exit 0; fi
    echo "not-found"; exit 1 ;;
  is-active)
    [ "$FAKE_LEGACY_ACTIVE" = "1" ] && exit 0
    exit 3 ;;
esac
exit 0
`;

let dir: string | undefined;

function run(env: Record<string, string>) {
  dir = mkdtempSync(join(tmpdir(), "fake-systemctl-"));
  const fake = join(dir, "systemctl");
  writeFileSync(fake, FAKE_SYSTEMCTL);
  chmodSync(fake, 0o755);
  return spawnSync("bash", [SCRIPT], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
    encoding: "utf-8",
  });
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("deploy/systemd/verify-zvoove-timers.sh (read-only host validation)", () => {
  test("a clean host (discovery enabled, no legacy units) passes", () => {
    const result = run({ FAKE_ENABLED_TIMERS: "powerpeople-zvoove-discovery.timer" });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("OK: discovery is the only Zvoove scheduler");
  });

  test("a host where the legacy units are still INSTALLED (even disabled) fails and says what to remove", () => {
    const result = run({
      FAKE_LEGACY_INSTALLED: "1",
      FAKE_LEGACY_STATE: "disabled",
      FAKE_ENABLED_TIMERS: "powerpeople-zvoove-discovery.timer",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("retired unit powerpeople-zvoove-onboarding.timer is still installed");
  });

  test("a host where the legacy timer is ENABLED and ACTIVE fails loudly", () => {
    const result = run({
      FAKE_LEGACY_INSTALLED: "1",
      FAKE_LEGACY_STATE: "enabled",
      FAKE_LEGACY_ACTIVE: "1",
      FAKE_ENABLED_TIMERS: "powerpeople-zvoove-discovery.timer powerpeople-zvoove-onboarding.timer",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("powerpeople-zvoove-onboarding.timer is enabled");
    expect(result.stderr).toContain("is active");
    expect(result.stderr).toContain("more than one Zvoove timer is enabled");
  });

  test("two enabled Zvoove timers fail even if neither is the legacy name", () => {
    const result = run({ FAKE_ENABLED_TIMERS: "powerpeople-zvoove-discovery.timer powerpeople-zvoove-other.timer" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("more than one Zvoove timer is enabled");
  });
});
