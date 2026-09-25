import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(__dirname, "../../..");
const SERVICE_PATH = join(ROOT, "deploy/systemd/powerpeople-zvoove-discovery.service");
const ROUTE_PATH = join(ROOT, "app/api/internal/zvoove-discovery/run/route.ts");

function read(path: string): string {
  return readFileSync(path, "utf-8");
}

describe("zvoove discovery systemd artifacts (Tickets 2-5)", () => {
  test("the service unit's ExecStart targets the loopback interface only", () => {
    const service = read(SERVICE_PATH);
    expect(service).toContain("http://127.0.0.1:3000/api/internal/zvoove-discovery/run");
    expect(service).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)[a-zA-Z0-9.-]+/);
  });

  test("the service unit is Type=oneshot and depends on the main app service", () => {
    const service = read(SERVICE_PATH);
    expect(service).toMatch(/Type=oneshot/);
    expect(service).toMatch(/Requires=powerpeople-onboarding\.service/);
    expect(service).toMatch(/After=powerpeople-onboarding\.service/);
  });

  test("uses a generous outer timeout decoupled from the 10-second polling cadence, not a tight one matching it", () => {
    const service = read(SERVICE_PATH);
    expect(service).toMatch(/--max-time 60\b/);
  });

  test("its Authorization header uses its own dedicated secret, never the changelog job's ZVOOVE_ONBOARDING_CRON_SECRET", () => {
    const service = read(SERVICE_PATH);
    const authLine = service.split("\n").find((line) => line.includes("Authorization: Bearer"));
    expect(authLine).toContain("ZVOOVE_DISCOVERY_CRON_SECRET");
    expect(authLine).not.toContain("ZVOOVE_ONBOARDING_CRON_SECRET");
  });

  test("the route never logs the bearer secret or the raw authorization header", () => {
    const route = read(ROUTE_PATH);
    expect(route).not.toMatch(/console\.(log|error|warn)\([^)]*(providedSecret|expectedSecret|authHeader)/);
  });

  test("the route calls the discovery cycle (discovery + invitation handoff), never invoking the changelog cycle function", () => {
    const route = read(ROUTE_PATH);
    expect(route).toMatch(/await runZvooveDiscoveryCycle\(\)/);
    expect(route).not.toMatch(/runZvooveOnboardingCycle\(\)/);
  });
});
