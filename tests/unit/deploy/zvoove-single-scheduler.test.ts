import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(__dirname, "../../..");
const SYSTEMD_DIR = join(ROOT, "deploy/systemd");

function read(path: string): string {
  return readFileSync(path, "utf-8");
}

describe("discovery is the only Zvoove scheduler (retired legacy onboarding cycle)", () => {
  test("no legacy Zvoove onboarding unit or runbook is part of the repository", () => {
    const legacy = readdirSync(SYSTEMD_DIR).filter((name) => /zvoove-onboarding/.test(name));
    expect(legacy).toEqual([]);
  });

  test("the set of timer units is explicit: adding another Zvoove timer must be a deliberate change to this test", () => {
    const timers = readdirSync(SYSTEMD_DIR)
      .filter((name) => name.endsWith(".timer"))
      .sort();
    // The submission-receipt recovery timer (EIN-02) is not a Zvoove scheduler: it generates PDFs.
    // The applicant archive timer (TASK3-PR4) is not one either: it only archives applicants in the database.
    // The Belehrungen OSH export timer is a gated zvoove WRITER, not a reader: it never discovers or imports
    // anything, so discovery stays the only timer that reads zvoove changes.
    // Likewise the Belehrungen reminders/renewal timer (BEL-P6): it sends Belehrungen emails.
    // The Belehrungsnachweis Personalakte upload timer (BEL-P9) is an independent, gated-off file upload job: it is
    // shipped, never installed by a deploy, and is not the zvoove discovery scheduler.
    expect(timers).toEqual([
      "powerpeople-applicant-archive.timer",
      "powerpeople-belehrung-completion-documents.timer",
      "powerpeople-belehrung-osh-export.timer",
      "powerpeople-belehrung-pe-export.timer",
      "powerpeople-belehrungen-jobs.timer",
      "powerpeople-document-reminders.timer",
      "powerpeople-submission-receipts.timer",
      "powerpeople-zvoove-discovery.timer",
    ]);

    const zvooveTimers = timers.filter((name) => name.includes("zvoove"));
    expect(zvooveTimers).toEqual(["powerpeople-zvoove-discovery.timer"]);
  });

  test("the legacy internal route, cycle and changelog ingestion code no longer exist", () => {
    for (const path of [
      "app/api/internal/zvoove-onboarding/run/route.ts",
      "lib/zvoove/onboarding-cycle.ts",
      "lib/zvoove/inbound/ingestion-service.ts",
      "lib/zvoove/inbound/changelog-service.ts",
    ]) {
      expect(existsSync(join(ROOT, path)), path).toBe(false);
    }
  });

  test("the legacy cron secret is not read by any application code", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry === ".next" || entry.startsWith(".")) continue;
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry) && read(full).includes("process.env.ZVOOVE_ONBOARDING_CRON_SECRET")) {
          offenders.push(full.replace(ROOT, ""));
        }
      }
    };
    walk(join(ROOT, "app"));
    walk(join(ROOT, "lib"));
    expect(offenders).toEqual([]);
  });

  test("the targeted invitation route (shared, manual) is untouched and still has its own secret", () => {
    const route = read(join(ROOT, "app/api/internal/zvoove-onboarding/process-invitation/route.ts"));
    expect(route).toContain("ZVOOVE_TARGETED_INVITATION_CRON_SECRET");
  });

  test("a read-only host validation script exists and checks the retired units and the single-timer rule", () => {
    const scriptPath = join(SYSTEMD_DIR, "verify-zvoove-timers.sh");
    expect(existsSync(scriptPath)).toBe(true);
    expect(statSync(scriptPath).mode & 0o111).not.toBe(0);

    const script = read(scriptPath);
    expect(script).toContain("powerpeople-zvoove-onboarding.timer");
    expect(script).toContain("more than one Zvoove timer is enabled");
    // Read-only: never changes unit state.
    expect(script).not.toMatch(/systemctl\s+(enable|disable|start|stop|mask|unmask|restart|daemon-reload)/);
  });

  test("the discovery runbook documents the retirement and the staging model", () => {
    const readme = read(join(SYSTEMD_DIR, "README-zvoove-discovery.md"));
    expect(readme).toMatch(/only\*\* Zvoove scheduler/);
    expect(readme).toContain("awaiting_release");
    expect(readme).toContain("verify-zvoove-timers.sh");
    expect(readme).not.toMatch(/enable --now powerpeople-zvoove-onboarding\.timer/);
  });
});
