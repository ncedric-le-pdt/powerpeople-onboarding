import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ATTESTATION_MIN_AGE_MS, formatRemaining, getAttestationWindow } from "@/lib/office/attestation-window";

const SINCE = "2026-10-16T10:00:00.000Z";
const SINCE_MS = new Date(SINCE).getTime();

describe("getAttestationWindow", () => {
  test("the unlock time is exactly 10 minutes after the uncertain write", () => {
    expect(getAttestationWindow(SINCE, SINCE_MS)?.unlocksAt.toISOString()).toBe("2026-10-16T10:10:00.000Z");
  });

  test("one millisecond before the boundary is still locked", () => {
    const window = getAttestationWindow(SINCE, SINCE_MS + ATTESTATION_MIN_AGE_MS - 1);
    expect(window?.remainingMs).toBe(1);
  });

  test("exactly 10 minutes is allowed (the database refuses only while created_at > now() - 10 min)", () => {
    expect(getAttestationWindow(SINCE, SINCE_MS + ATTESTATION_MIN_AGE_MS)?.remainingMs).toBe(0);
  });

  test("after the boundary nothing remains", () => {
    expect(getAttestationWindow(SINCE, SINCE_MS + ATTESTATION_MIN_AGE_MS + 60_000)?.remainingMs).toBe(0);
  });

  test.each([null, undefined, "", "not-a-date"])("a missing or unparseable timestamp (%s) does not gate", (value) => {
    expect(getAttestationWindow(value, SINCE_MS)).toBeNull();
  });
});

describe("formatRemaining", () => {
  test.each([
    [600_000, "10 Min. 00 Sek."],
    [425_000, "7 Min. 05 Sek."],
    [42_000, "42 Sek."],
    [1, "1 Sek."],
    [1_001, "2 Sek."],
  ])("%i ms -> %s", (ms, text) => {
    expect(formatRemaining(ms)).toBe(text);
  });
});

describe("drift guard", () => {
  test("the UI's waiting period equals the interval the database enforces", () => {
    const migration = readFileSync("supabase/migrations/20261024090000_zvoove_document_export_recovery.sql", "utf8");
    const match = migration.match(/created_at > now\(\) - interval '(\d+) minutes'/);
    expect(match).not.toBeNull();
    expect(Number(match![1]) * 60_000).toBe(ATTESTATION_MIN_AGE_MS);
  });
});
