import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(__dirname, "../../..");
const SERVICE_PATH = join(ROOT, "deploy/systemd/powerpeople-zvoove-onboarding.service");
const TIMER_PATH = join(ROOT, "deploy/systemd/powerpeople-zvoove-onboarding.timer");
const README_PATH = join(ROOT, "deploy/systemd/README-zvoove-onboarding.md");
const ONBOARDING_CYCLE_PATH = join(ROOT, "lib/zvoove/onboarding-cycle.ts");
const ROUTE_PATH = join(ROOT, "app/api/internal/zvoove-onboarding/run/route.ts");

function read(path: string): string {
  return readFileSync(path, "utf-8");
}

describe("zvoove onboarding systemd artifacts (Ticket T8A — inert, not installed)", () => {
  test("the service unit's ExecStart targets the loopback interface only", () => {
    const service = read(SERVICE_PATH);
    expect(service).toContain("http://127.0.0.1:3000/api/internal/zvoove-onboarding/run");
    expect(service).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)[a-zA-Z0-9.-]+/);
  });

  test("the service unit is Type=oneshot and depends on the main app service", () => {
    const service = read(SERVICE_PATH);
    expect(service).toMatch(/Type=oneshot/);
    expect(service).toMatch(/Requires=powerpeople-onboarding\.service/);
    expect(service).toMatch(/After=powerpeople-onboarding\.service/);
  });

  test("the timer's cadence is approximately every 5 minutes", () => {
    const timer = read(TIMER_PATH);
    expect(timer).toMatch(/OnCalendar=\*:0\/5/);
    expect(timer).toMatch(/Persistent=true/);
  });

  test("neither unit file contains any install/enable/start invocation of itself — they are inert artifacts only", () => {
    for (const path of [SERVICE_PATH, TIMER_PATH]) {
      const content = read(path);
      expect(content).not.toMatch(/systemctl\s+(enable|start|daemon-reload)/);
    }
  });

  test("the README still documents its T8B/T0 prerequisite history and now also its cutover relationship with the discovery timer (Tickets 2-5)", () => {
    const readme = read(README_PATH);
    expect(readme).toMatch(/T8B/);
    expect(readme.toLowerCase()).toContain("t0");
    // Superseded-by-discovery-timer status note, not a blanket
    // do-not-install warning — this unit is now live in production.
    expect(readme).toMatch(/zvoove-discovery/);
    expect(readme.toLowerCase()).toContain("cutover");
  });

  test("neither the onboarding-cycle module nor the route introduces activation/T0/historical-filtering logic", () => {
    for (const path of [ONBOARDING_CYCLE_PATH, ROUTE_PATH]) {
      const content = read(path);
      expect(content).not.toContain("zvoove_inbound_activate_polling");
      expect(content).not.toContain("lastEditDate");
      expect(content).not.toContain("candidate_not_found");
      expect(content).not.toContain("consecutive_not_found_count");
      expect(content).not.toContain("first_not_found_at");
    }
  });

  test("the systemd unit names are spelled consistently across both units and the README (no typo variants)", () => {
    const combined = [read(SERVICE_PATH), read(TIMER_PATH), read(README_PATH)].join("\n");
    expect(combined).not.toMatch(/powerpeove/);
    expect(combined).toMatch(/powerpeople-zvoove-onboarding\.service/);
    expect(combined).toMatch(/powerpeople-zvoove-onboarding\.timer/);
  });
});
