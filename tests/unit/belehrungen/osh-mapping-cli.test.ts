import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const SCRIPT = join(__dirname, "../../../scripts/belehrungen/osh-mapping.mjs");

function run(args: string[], env: Record<string, string | undefined> = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 10_000,
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

describe("scripts/belehrungen/osh-mapping.mjs", () => {
  test("refuses to run without the operator secret", () => {
    const r = run(["status"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("BELEHRUNGEN_OSH_OPERATOR_SECRET is required");
  });

  test("only ever talks to a loopback address", () => {
    for (const url of ["https://app.example.invalid", "http://10.0.0.5:3000", "http://example.com"]) {
      const r = run(["status"], { BELEHRUNGEN_OSH_OPERATOR_SECRET: "s", APP_INTERNAL_URL: url });
      expect(r.code, url).toBe(1);
      expect(r.out).toContain("must be a loopback address");
    }
  });

  test("approve cannot run without the approver, the proposal and the exact sentence", () => {
    const env = { BELEHRUNGEN_OSH_OPERATOR_SECRET: "s" };
    expect(run(["approve", "--proposal", "x", "--by", "me"], env).out).toContain("--statement is required");
    expect(run(["approve", "--proposal", "x", "--statement", "s"], env).out).toContain("--by is required");
    expect(run(["approve", "--by", "me", "--statement", "s"], env).out).toContain("--proposal is required");
  });

  test("propose and revoke need every field: no key, training or reason is ever defaulted", () => {
    const env = { BELEHRUNGEN_OSH_OPERATOR_SECRET: "s" };
    expect(run(["propose", "--training", "sicherheit", "--type", "safety", "--by", "me"], env).out).toContain("--key is required");
    expect(run(["propose", "--type", "safety", "--key", "1", "--by", "me"], env).out).toContain("--training is required");
    expect(run(["revoke", "--training", "sicherheit", "--by", "me"], env).out).toContain("--reason is required");
    expect(run(["catalog"], env).out).toContain("--type is required");
  });

  test("an unknown command prints the usage and fails", () => {
    const r = run(["delete"], { BELEHRUNGEN_OSH_OPERATOR_SECRET: "s" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("usage:");
  });
});
