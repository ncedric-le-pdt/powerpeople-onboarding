import { describe, expect, test } from "vitest";
import {
  generateResumeToken,
  generateResumeTokenId,
  hashResumeToken,
} from "@/lib/applicants/tokens";

// lib/applicants/tokens.ts does not import "server-only" — confirmed by
// inspection (grep across lib/ for the server-only import list) — so it
// is safely importable in a plain Vitest/Node test without weakening any
// guard. lib/applicants/recovery-links.ts, by contrast, does import
// "server-only" and is NOT imported here — see the final report for why
// it's deferred to integration testing instead.

describe("generateResumeToken", () => {
  test("returns a non-empty string", () => {
    const token = generateResumeToken();
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(0);
  });

  test("is URL-safe (base64url alphabet only)", () => {
    const token = generateResumeToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test("has a length consistent with 32 bytes of entropy, base64url-encoded", () => {
    // 32 raw bytes → 43 base64url characters (no padding).
    const token = generateResumeToken();
    expect(token.length).toBe(43);
  });

  test("repeated calls produce different tokens", () => {
    const tokens = new Set(Array.from({ length: 20 }, () => generateResumeToken()));
    expect(tokens.size).toBe(20);
  });
});

describe("hashResumeToken", () => {
  test("is deterministic for the same input", () => {
    const token = generateResumeToken();
    expect(hashResumeToken(token)).toBe(hashResumeToken(token));
  });

  test("different raw tokens produce different hashes", () => {
    const a = hashResumeToken(generateResumeToken());
    const b = hashResumeToken(generateResumeToken());
    expect(a).not.toBe(b);
  });

  test("produces a 64-character lowercase hex string (SHA-256)", () => {
    const hash = hashResumeToken(generateResumeToken());
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the hash never contains the raw token as a substring", () => {
    const token = generateResumeToken();
    const hash = hashResumeToken(token);
    expect(hash).not.toContain(token);
  });
});

describe("generateResumeTokenId", () => {
  test("returns a valid UUID", () => {
    const id = generateResumeTokenId();
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  test("repeated calls produce different ids", () => {
    const ids = new Set(Array.from({ length: 20 }, () => generateResumeTokenId()));
    expect(ids.size).toBe(20);
  });
});
