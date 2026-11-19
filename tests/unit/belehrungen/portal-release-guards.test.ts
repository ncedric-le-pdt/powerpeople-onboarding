import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const MIGRATION = readFileSync("supabase/migrations/20261104090000_belehrungen_employee_portal.sql", "utf8");

describe("B3 keeps the safety locks closed", () => {
  test("the migration never enables live sending or automatic invitations", () => {
    expect(MIGRATION).not.toMatch(/live_sending_enabled\s*=\s*true/i);
    expect(MIGRATION).not.toMatch(/automatic_invitations_enabled\s*=\s*true/i);
    expect(MIGRATION).not.toMatch(/update\s+public\.belehrung_settings/i);
    expect(MIGRATION).not.toMatch(/insert\s+into\s+public\.belehrung_settings/i);
  });

  test("the code-level live-sending lock is open (approved); the database flag and the send mode remain the other gates", () => {
    expect(readFileSync("lib/belehrungen/config.ts", "utf8")).toMatch(/BELEHRUNGEN_LIVE_SENDING_UNLOCKED\s*=\s*true/);
  });

  test("the API roles get no direct write access and the answer key stays unreadable", () => {
    expect(MIGRATION).not.toMatch(/grant\s+(insert|update|delete|all)[^;]*\bto\s+(anon|authenticated|service_role)/i);
    expect(MIGRATION).not.toMatch(/grant\s+select\s+on\s+public\.belehrung_(options|questions|portal_sessions)\b/i);
  });

  test("no training video is stored in the repository", () => {
    expect(readFileSync(".gitignore", "utf8")).toMatch(/^\*\.mp4$/m);
  });
});

describe("invitation token log redaction (nginx)", () => {
  const conf = readFileSync("deploy/nginx/belehrungen-log-redaction.conf", "utf8");
  const active = conf.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

  test("the access-log format never logs the raw request line, URI or referrer", () => {
    const format = active.slice(active.indexOf("log_format"));
    for (const variable of ["$request ", "$request\n", "$request\"", "$request_uri", "$uri", "$http_referer", "$args"]) {
      expect(format, variable).not.toContain(variable);
    }
    expect(format).toContain("$pp_log_uri");
  });

  test("the map replaces the token segment with a fixed marker", () => {
    const match = active.match(/~\^\(\?<pp_prefix>([^)]+)\)(\[[^\]]+\]\*)/);
    expect(match).not.toBeNull();
    const pattern = new RegExp(`^(${match![1]})${match![2]}`);
    const redact = (uri: string) => (pattern.test(uri) ? uri.replace(pattern, "$1[redacted]") : uri);
    expect(redact("/belehrungen/start/SECRET_Tok-en123")).toBe("/belehrungen/start/[redacted]");
    expect(redact("/belehrungen/start/SECRET?x=1")).toBe("/belehrungen/start/[redacted]?x=1");
    expect(redact("/belehrungen/sicherheit")).toBe("/belehrungen/sicherheit");
    expect(redact("/belehrungen/start/SECRET")).not.toContain("SECRET");
  });
});
