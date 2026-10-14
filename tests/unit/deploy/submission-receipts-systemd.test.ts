import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");

describe("Einreichungsnachweis recovery units", () => {
  const service = read("powerpeople-submission-receipts.service");
  const timer = read("powerpeople-submission-receipts.timer");

  test("the timer fires every 5 minutes on a fixed grid and is persistent", () => {
    expect(timer).toMatch(/^OnCalendar=\*:0\/5$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
    expect(timer).toMatch(/^WantedBy=timers\.target$/m);
  });

  test("the service calls only the loopback route, with the dedicated secret, and fails on HTTP errors", () => {
    expect(service).toContain("http://127.0.0.1:3000/api/internal/submission-receipts/run");
    expect(service).toContain("--fail");
    expect(service).toContain("SUBMISSION_RECEIPT_CRON_SECRET");
    expect(service).not.toMatch(/DOCUMENT_REMINDER_CRON_SECRET|ZVOOVE_/);
    expect(service).toMatch(/^Type=oneshot$/m);
  });

  test("it is independent of every Zvoove scheduler", () => {
    for (const text of [service, timer]) {
      expect(text.replace(/^#.*$/gm, "")).not.toMatch(/zvoove/i);
    }
  });

  test("the runbook documents install, the secret and the migration prerequisite", () => {
    const readme = read("README-submission-receipts.md");
    expect(readme).toContain("20261029090000_submission_receipts.sql");
    expect(readme).toContain("SUBMISSION_RECEIPT_CRON_SECRET");
    expect(readme).toContain("enable --now powerpeople-submission-receipts.timer");
  });
});
