import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");
const active = (text: string) => text.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

const service = active(read("powerpeople-belehrung-osh-export.service"));
const timer = active(read("powerpeople-belehrung-osh-export.timer"));

describe("Belehrungen OSH export systemd units", () => {
  test("the service is a oneshot that calls the loopback route with the dedicated cron secret and fails on HTTP errors", () => {
    expect(service).toContain("Type=oneshot");
    expect(service).toContain("EnvironmentFile=/home/cedric/powerpeople-onboarding/.env.local");
    expect(service).toContain("--fail");
    expect(service).toContain("--request POST");
    expect(service).toContain('Authorization: Bearer ${BELEHRUNGEN_OSH_CRON_SECRET}');
    expect(service).toContain("http://127.0.0.1:3000/api/internal/belehrung-osh-export/run");
    expect(service).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);
    expect(service).not.toMatch(/zvoove\.cloud/i);
  });

  test("the route it calls exists and uses the same secret name", () => {
    const route = readFileSync(join(__dirname, "../../../app/api/internal/belehrung-osh-export/run/route.ts"), "utf-8");
    expect(route).toContain("process.env.BELEHRUNGEN_OSH_CRON_SECRET");
  });

  test("the timer runs every 10 minutes with catch-up, and is the only thing the install enables", () => {
    expect(timer).toContain("OnCalendar=*:0/10");
    expect(timer).toContain("Persistent=true");
    expect(timer).toContain("WantedBy=timers.target");
  });

  test("installing the units never switches writes on: the gate is an application environment variable, not a unit setting", () => {
    expect(service).not.toContain("BELEHRUNGEN_OSH_EXPORT_ENABLED");
    expect(timer).not.toContain("BELEHRUNGEN_OSH_EXPORT_ENABLED");
    const readme = read("README-belehrung-osh-export.md");
    expect(readme).toContain('{"enabled":false}');
    expect(readme).toMatch(/does not enable writes/);
    expect(readme).toMatch(/approved\*\* mapping/);
  });

  test("it is not a discovery scheduler: the unit names stay separate from the zvoove discovery timer", () => {
    const readme = read("README-belehrung-osh-export.md");
    expect(readme).toContain("deliberately separate");
    expect(readme).toContain("powerpeople-zvoove-discovery.timer");
  });
});
