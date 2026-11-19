import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");

describe("Belehrungen completion document recovery units", () => {
  const service = read("powerpeople-belehrung-completion-documents.service");
  const timer = read("powerpeople-belehrung-completion-documents.timer");

  test("the timer fires every 5 minutes on a fixed grid and is persistent", () => {
    expect(timer).toMatch(/^OnCalendar=\*:0\/5$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
  });

  test("the service calls only the loopback route with its dedicated secret", () => {
    expect(service).toContain("http://127.0.0.1:3000/api/internal/belehrung-completion-documents/run");
    expect(service).toContain("--fail");
    expect(service).toContain("BELEHRUNG_COMPLETION_CRON_SECRET");
    expect(service).not.toMatch(/SUBMISSION_RECEIPT_CRON_SECRET|DOCUMENT_REMINDER_CRON_SECRET/);
    expect(service).toMatch(/^Type=oneshot$/m);
  });
});
