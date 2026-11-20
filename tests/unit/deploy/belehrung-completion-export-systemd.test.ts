import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");
const code = (text: string) => text.replace(/^#.*$/gm, "");

describe("Belehrungsnachweis export units", () => {
  const service = read("powerpeople-belehrung-completion-export.service");
  const timer = read("powerpeople-belehrung-completion-export.timer");
  const readme = read("README-belehrung-completion-export.md");

  test("the timer is only a safety net: every 5 minutes on a fixed grid, persistent", () => {
    expect(timer).toMatch(/^OnCalendar=\*:0\/5$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
    expect(timer).toMatch(/^WantedBy=timers\.target$/m);
  });

  test("the service calls only the loopback route with its dedicated secret and fails on HTTP errors", () => {
    expect(service).toContain("http://127.0.0.1:3000/api/internal/belehrung-completion-export/run");
    expect(service).toContain("--fail");
    expect(service).toContain("BELEHRUNG_COMPLETION_EXPORT_CRON_SECRET");
    expect(service).not.toMatch(/SUBMISSION_RECEIPT_CRON_SECRET|BELEHRUNGEN_OSH_CRON_SECRET|ZVOOVE_DISCOVERY/);
    expect(service).toMatch(/^Type=oneshot$/m);
  });

  test("it never touches the discovery timer", () => {
    for (const text of [code(service), code(timer)]) expect(text).not.toMatch(/discovery/i);
  });

  test("the runbook ships it gated off and documents migration, install and activation", () => {
    expect(readme).toContain("20261120160000_belehrung_completion_exports.sql");
    expect(readme).toContain("ZVOOVE_COMPLETION_EXPORT_ENABLED=true");
    expect(readme).toContain("enable --now powerpeople-belehrung-completion-export.timer");
    expect(readme).toContain("Shipped gated OFF");
    expect(readme).toContain("Rollout checklist");
    expect(readme).toContain("Keep the feature disabled");
    expect(readme).toContain("`reconciliation_required`: identify and resolve");
    expect(readme).toContain("Nothing is ever re-sent automatically");
  });
});
