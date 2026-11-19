import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  checkEnv,
  checkLocks,
  checkNginx,
  checkQuestionSets,
  checkSchema,
  checkVideos,
  renderTable,
  verdict,
} from "../../../scripts/belehrungen/preflight-checks.mjs";

const goodEnv = {
  NEXT_PUBLIC_APP_URL: "https://bewerberbogen.example.eu",
  SUPABASE_INTERNAL_URL: "http://127.0.0.1:8000",
  SUPABASE_SECRET_KEY: "secret-value",
  RECOVERY_EMAIL_FROM: "noreply@example.eu",
};
const status = (rs: { name: string; status: string }[], name: string) => rs.find((r) => r.name === name)?.status;

describe("preflight env", () => {
  test("a complete environment passes", () => {
    expect(verdict(checkEnv(goodEnv))).toBe(true);
  });
  test.each([
    ["NEXT_PUBLIC_APP_URL", { NEXT_PUBLIC_APP_URL: "http://x.eu" }],
    ["NEXT_PUBLIC_APP_URL", { NEXT_PUBLIC_APP_URL: "https://x.eu/" }],
    ["env SUPABASE_SECRET_KEY", { SUPABASE_SECRET_KEY: "" }],
    ["env RECOVERY_EMAIL_FROM", { RECOVERY_EMAIL_FROM: "nope" }],
    ["env BELEHRUNGEN_SEND_MODE", { BELEHRUNGEN_SEND_MODE: "banana" }],
    ["env BELEHRUNGEN_INVITATION_TTL_DAYS", { BELEHRUNGEN_INVITATION_TTL_DAYS: "999" }],
  ])("%s malformed fails", (_name, override) => {
    const rs = checkEnv({ ...goodEnv, ...override });
    expect(verdict(rs)).toBe(false);
    expect(rs.filter((r) => r.status === "FAIL").length).toBeGreaterThan(0);
  });
  test("never prints the secret", () => {
    expect(renderTable(checkEnv(goodEnv))).not.toContain("secret-value");
  });
});

describe("preflight locks", () => {
  const source = readFileSync(join(__dirname, "../../../lib/belehrungen/config.ts"), "utf8");
  test("reads the real config constant and reports the source lock as INFO", () => {
    const rs = checkLocks(source, { live_sending_enabled: false, automatic_invitations_enabled: false });
    expect(status(rs, "lock BELEHRUNGEN_LIVE_SENDING_UNLOCKED")).toBe("INFO");
    expect(rs.find((r) => r.name === "lock BELEHRUNGEN_LIVE_SENDING_UNLOCKED")?.detail).toContain("TRUE (open)");
    expect(verdict(rs)).toBe(true);
  });
  test("open lock is shown as open; missing constant or settings fails", () => {
    expect(checkLocks("export const BELEHRUNGEN_LIVE_SENDING_UNLOCKED = true;", { live_sending_enabled: true, automatic_invitations_enabled: false })[0].detail).toContain("TRUE");
    expect(verdict(checkLocks("", { live_sending_enabled: false, automatic_invitations_enabled: false }))).toBe(false);
    expect(verdict(checkLocks(source, null))).toBe(false);
  });
  test("automatic invitations must be off", () => {
    expect(verdict(checkLocks(source, { live_sending_enabled: false, automatic_invitations_enabled: true }))).toBe(false);
  });
});

describe("preflight data", () => {
  test("schema probes", () => {
    expect(checkSchema([{ table: "a", ok: true }]).status).toBe("PASS");
    expect(checkSchema([{ table: "a", ok: false, code: "42P01" }]).detail).toContain("a [42P01]");
  });
  test("one released question set per training", () => {
    const sets = [{ training: "sicherheit", version: 1, status: "released" }, { training: "folgebelehrung", version: 1, status: "draft" }];
    const rs = checkQuestionSets(sets);
    expect(rs.map((r) => r.status)).toEqual(["PASS", "FAIL"]);
  });
  test("videos need a released row and the bucket files", () => {
    const sha = "a".repeat(64);
    const v = (training: string, extra = {}) => ({ training, version: 1, status: "released", sha256: sha, subtitle_path: null, duration_seconds: 540, ...extra });
    expect(checkVideos([v("sicherheit"), v("folgebelehrung")], { sicherheit: [`${sha}.mp4`], folgebelehrung: [`${sha}.mp4`] }).map((r) => r.status)).toEqual(["PASS", "PASS"]);
    expect(checkVideos([v("sicherheit")], { sicherheit: [`${sha}.mp4`] }).map((r) => r.status)).toEqual(["PASS", "FAIL"]);
    expect(checkVideos([v("sicherheit")], { sicherheit: [] })[0].status).toBe("FAIL");
    expect(checkVideos([v("sicherheit", { subtitle_path: "x" })], { sicherheit: [`${sha}.mp4`] })[0].status).toBe("FAIL");
  });
});

describe("preflight nginx result", () => {
  test("accepts a fresh passing result only", () => {
    expect(checkNginx("PASS x\nALL CHECKS PASSED\n", 1000).status).toBe("PASS");
    expect(checkNginx("PASS x\nALL CHECKS PASSED\n", 25 * 3600 * 1000).status).toBe("FAIL");
    expect(checkNginx("FAIL x\nCHECKS FAILED", 1000).status).toBe("FAIL");
    expect(checkNginx("FAIL x\nALL CHECKS PASSED", 1000).status).toBe("FAIL");
    expect(checkNginx(null, 0).status).toBe("FAIL");
  });
});

describe("preflight is read-only", () => {
  test("the script performs no write, upload, rpc or lock change", () => {
    const src = readFileSync(join(__dirname, "../../../scripts/belehrungen/preflight.mjs"), "utf8");
    expect(src).not.toMatch(/\.(insert|update|upsert|delete|rpc|upload|remove)\(/);
    expect(src).not.toMatch(/writeFile|appendFile/);
  });
});
