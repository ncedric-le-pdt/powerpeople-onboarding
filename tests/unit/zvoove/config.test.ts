import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getZvooveConfig } from "@/lib/zvoove/config";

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
