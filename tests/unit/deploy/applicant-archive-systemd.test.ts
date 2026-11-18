import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");

describe("automatic applicant archive units", () => {
  const service = read("powerpeople-applicant-archive.service");
  const timer = read("powerpeople-applicant-archive.timer");

  test("the timer runs once a day and is persistent", () => {
    expect(timer).toMatch(/^OnCalendar=\*-\*-\* 03:30:00$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
    expect(timer).toMatch(/^WantedBy=timers\.target$/m);
  });

  test("the service calls only the loopback route with its dedicated secret and fails on HTTP errors", () => {
    expect(service).toContain("http://127.0.0.1:3000/api/internal/applicant-archive/run");
    expect(service).toContain("--fail");
    expect(service).toContain("APPLICANT_ARCHIVE_CRON_SECRET");
    expect(service).not.toMatch(/SUBMISSION_RECEIPT_CRON_SECRET|DOCUMENT_REMINDER_CRON_SECRET|ZVOOVE_/);
    expect(service).toMatch(/^Type=oneshot$/m);
  });

  test("the runbook states the job is off by default and how it is enabled", () => {
    const readme = read("README-applicant-archive.md");
    expect(readme).toContain("OFF by default");
    expect(readme).toContain("auto_archive_enabled");
    expect(readme).toContain("20261120120000_applicant_auto_archive.sql");
    expect(readme).toContain("enable --now powerpeople-applicant-archive.timer");
  });
});
