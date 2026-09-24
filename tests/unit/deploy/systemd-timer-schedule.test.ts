import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// Regression guard for a real production incident: both timers used to
// be defined purely with OnBootSec=/OnUnitActiveSec= (monotonic,
// relative to boot / to the triggered service's own last activation).
// On a host that had already been running for weeks, enabling such a
// timer left it permanently unscheduled (`NextElapseUSecMonotonic`
// infinite, `Trigger=n/a`) — OnBootSec's one-shot deadline had already
// passed for the current boot, and OnUnitActiveSec had no prior
// activation to anchor to. OnCalendar= is computed from wall-clock
// "now", so it never has this gap. This test only checks the on-disk
// unit files, not systemd's runtime behavior.

const ROOT = join(__dirname, "../../..");
const REMINDER_TIMER_PATH = join(ROOT, "deploy/systemd/powerpeople-document-reminders.timer");
const ZVOOVE_TIMER_PATH = join(ROOT, "deploy/systemd/powerpeople-zvoove-onboarding.timer");

function read(path: string): string {
  return readFileSync(path, "utf-8");
}

describe("document-reminder timer schedule", () => {
  const timer = read(REMINDER_TIMER_PATH);

  test("uses a wall-clock OnCalendar schedule of every 15 minutes", () => {
    expect(timer).toMatch(/OnCalendar=\*:0\/15\b/);
  });

  test("Persistent=true is set", () => {
    expect(timer).toMatch(/Persistent=true/);
  });

  test("no monotonic scheduling directive remains", () => {
    expect(timer).not.toMatch(/OnBootSec=/);
    expect(timer).not.toMatch(/OnUnitActiveSec=/);
  });
});

describe("zvoove onboarding timer schedule", () => {
  const timer = read(ZVOOVE_TIMER_PATH);

  test("uses a wall-clock OnCalendar schedule of once per minute", () => {
    expect(timer).toMatch(/OnCalendar=\*-\*-\* \*:\*:00/);
  });

  test("Persistent=true is set", () => {
    expect(timer).toMatch(/Persistent=true/);
  });

  test("no monotonic scheduling directive remains", () => {
    expect(timer).not.toMatch(/OnBootSec=/);
    expect(timer).not.toMatch(/OnUnitActiveSec=/);
  });

  test("still carries its explicit do-not-install activation gate", () => {
    expect(timer).toMatch(/DO NOT INSTALL\/ENABLE\/START/);
  });
});
