import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const DIR = join(__dirname, "../../../deploy/systemd");
const read = (name: string) => readFileSync(join(DIR, name), "utf-8");

describe("BEL-P9 PE export units", () => {
  const service = read("powerpeople-belehrung-pe-export.service");
  const timer = read("powerpeople-belehrung-pe-export.timer");

  test("the service calls only the loopback route with its own secret", () => {
    expect(service).toContain("http://127.0.0.1:3000/api/internal/belehrung-pe-export/run");
    expect(service).toContain("BELEHRUNGEN_PE_CRON_SECRET");
    const directives = service.split("\n").filter((line) => !line.startsWith("#")).join("\n");
    expect(directives).not.toMatch(/BELEHRUNGEN_PE_OPERATOR_SECRET|OSH|RECEIPT/);
    expect(service).toContain("Type=oneshot");
  });

  test("the timer is a plain schedule that is never enabled by the file itself", () => {
    expect(timer).toContain("OnCalendar=*:0/15");
    expect(timer).toContain("Persistent=true");
    expect(timer).not.toMatch(/^\s*Wants=|^\s*Requires=/m);
  });

  test("the runbook warns not to install before the activation runbook", () => {
    expect(read("README-belehrung-pe-export.md")).toMatch(/Do not install before the activation runbook/);
  });
});
