import { describe, expect, test } from "vitest";
import { transferTimeoutMs } from "@/lib/zvoove/transfer-timeout";

describe("transferTimeoutMs", () => {
  test.each([0, 1, 41_056, 1_048_576])("a file of up to 1 MiB (%i bytes) keeps the previous fixed 10 s", (bytes) => {
    expect(transferTimeoutMs(bytes)).toBe(10_000);
  });

  test("grows by 5 s per started MiB beyond 1 MiB", () => {
    expect(transferTimeoutMs(1_048_577)).toBe(20_000);
    expect(transferTimeoutMs(5 * 1_048_576)).toBe(35_000);
  });

  test("the residence-permit-sized document (10,002,671 bytes) and the upload ceiling (10 MiB) both get 60 s", () => {
    expect(transferTimeoutMs(10_002_671)).toBe(60_000);
    expect(transferTimeoutMs(10_485_760)).toBe(60_000);
  });

  test("is capped at 90 s", () => {
    expect(transferTimeoutMs(500 * 1_048_576)).toBe(90_000);
  });

  test("a non-finite size falls back to the base timeout", () => {
    expect(transferTimeoutMs(Number.NaN)).toBe(10_000);
  });
});
