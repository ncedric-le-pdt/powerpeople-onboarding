import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getZvooveConfig, getZvooveContactOperatorId } from "@/lib/zvoove/config";

// "server-only" throws unconditionally on import outside a Next.js
// server-bundle context — same neutralization every other server-only
// unit test in this project uses (see tests/unit/supabase/urls.test.ts).
vi.mock("server-only", () => ({}));

describe("getZvooveConfig", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    delete process.env.ZVOOVE_API_KEY;
  });

  afterEach(() => {
    process.env = envSnapshot;
  });

  test("throws a safe configuration error when ZVOOVE_API_KEY is missing", () => {
    expect(() => getZvooveConfig()).toThrow(/ZVOOVE_API_KEY/);
  });

  test("the missing-key error never contains a key value (there is none to leak, but guard the message shape)", () => {
    try {
      getZvooveConfig();
      throw new Error("expected getZvooveConfig to throw");
    } catch (err) {
      expect((err as Error).message).toBe("Missing required environment variable: ZVOOVE_API_KEY");
    }
  });

  test("returns the configured key and the fixed production base URL", () => {
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
    const config = getZvooveConfig();
    expect(config.apiKey).toBe("test-only-fake-key-value");
    expect(config.baseUrl).toBe("https://api.zvoove.cloud");
  });

  test("baseUrl is not influenced by any NEXT_PUBLIC_* variable", () => {
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
    process.env.NEXT_PUBLIC_ZVOOVE_API_BASE_URL = "https://attacker.example.invalid";
    const config = getZvooveConfig();
    expect(config.baseUrl).toBe("https://api.zvoove.cloud");
    delete process.env.NEXT_PUBLIC_ZVOOVE_API_BASE_URL;
  });
});

describe("source-level guard: no client-side secret usage", () => {
  test("lib/zvoove/config.ts never reads a NEXT_PUBLIC_* variable and is marked server-only", async () => {
    const fs = await import("node:fs/promises");
    const source = await fs.readFile(new URL("../../../lib/zvoove/config.ts", import.meta.url), "utf-8");
    expect(source).toContain('import "server-only"');
    expect(source).not.toMatch(/NEXT_PUBLIC_/);
  });
});

describe("getZvooveContactOperatorId", () => {
  let envSnapshot: NodeJS.ProcessEnv;

  beforeEach(() => {
    envSnapshot = { ...process.env };
    delete process.env.ZVOOVE_CONTACT_OPERATOR_ID;
  });

  afterEach(() => {
    process.env = envSnapshot;
  });

  test("returns the configured operator id", () => {
    process.env.ZVOOVE_CONTACT_OPERATOR_ID = "SYS";
    expect(getZvooveContactOperatorId()).toBe("SYS");
  });

  test("trims surrounding whitespace", () => {
    process.env.ZVOOVE_CONTACT_OPERATOR_ID = "  SYS\n";
    expect(getZvooveContactOperatorId()).toBe("SYS");
  });

  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["whitespace only", "   "],
    ["inner space", "S YS"],
    ["punctuation", "SYS;DROP"],
    ["quotes", '"SYS"'],
    ["longer than 32 characters", "A".repeat(33)],
  ])("returns null when %s", (_label, value) => {
    if (value !== undefined) process.env.ZVOOVE_CONTACT_OPERATOR_ID = value;
    expect(getZvooveContactOperatorId()).toBeNull();
  });

  test("accepts letters, digits, '_' and '-' up to 32 characters", () => {
    process.env.ZVOOVE_CONTACT_OPERATOR_ID = "Op_1-" + "x".repeat(27);
    expect(getZvooveContactOperatorId()).toBe("Op_1-" + "x".repeat(27));
  });

  test("never throws, and a missing operator id does not affect getZvooveConfig", () => {
    process.env.ZVOOVE_API_KEY = "test-only-fake-key-value";
    expect(() => getZvooveContactOperatorId()).not.toThrow();
    expect(getZvooveConfig().apiKey).toBe("test-only-fake-key-value");
  });
});
