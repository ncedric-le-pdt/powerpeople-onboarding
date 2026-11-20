import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");

describe("Belehrungen jobs units", () => {
  const service = read("powerpeople-belehrungen-jobs.service");
  const timer = read("powerpeople-belehrungen-jobs.timer");

  test("the timer fires on a fixed grid and is persistent", () => {
    expect(timer).toMatch(/^OnCalendar=\*:0\/10$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
    expect(timer).toMatch(/^WantedBy=timers\.target$/m);
  });

  test("the service calls only the loopback route with the dedicated secret and fails on HTTP errors", () => {
    expect(service).toContain("http://127.0.0.1:3000/api/internal/belehrungen/run");
    expect(service).toContain("--fail");
    expect(service).toContain("BELEHRUNGEN_JOBS_CRON_SECRET");
    expect(service).not.toMatch(/SUBMISSION_RECEIPT_CRON_SECRET|DOCUMENT_REMINDER_CRON_SECRET|ZVOOVE_/);
    expect(service).toMatch(/^Type=oneshot$/m);
  });

  test("it is independent of every Zvoove scheduler", () => {
    for (const text of [service, timer]) expect(text.replace(/^#.*$/gm, "")).not.toMatch(/zvoove/i);
  });

  test("the runbook documents the gates, the migration and the install", () => {
    const readme = read("README-belehrungen-jobs.md");
    expect(readme).toContain("20261119300000_belehrungen_reminders_renewal.sql");
    expect(readme).toContain("BELEHRUNGEN_JOBS_CRON_SECRET");
    expect(readme).toContain("renewal_interval_reviewed_at");
    expect(readme).toContain("enable --now powerpeople-belehrungen-jobs.timer");
    expect(readme).toContain("OnCalendar=*:0/10");
    expect(readme).toContain("daemon-reload");
  });
});
