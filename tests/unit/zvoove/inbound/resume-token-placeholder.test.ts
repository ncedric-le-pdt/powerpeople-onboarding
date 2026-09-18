import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { generateResumeTokenPlaceholderHash } from "@/lib/zvoove/inbound/resume-token-placeholder";

describe("generateResumeTokenPlaceholderHash", () => {
  test("returns a 64-character lowercase hex SHA-256 digest, matching the shape of a real resume_token_hash", () => {
    const hash = generateResumeTokenPlaceholderHash();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("returns a different value on every call — never a fixed/predictable placeholder", () => {
    const values = new Set(Array.from({ length: 20 }, () => generateResumeTokenPlaceholderHash()));
    expect(values.size).toBe(20);
  });
});
