import { describe, expect, test } from "vitest";
import { maskTrailing4 } from "@/lib/utils/masking";

describe("maskTrailing4", () => {
  test("null returns the current placeholder", () => {
    expect(maskTrailing4(null)).toBe("–");
  });

  test("empty string returns the current placeholder", () => {
    expect(maskTrailing4("")).toBe("–");
  });

  test("whitespace-only returns the current placeholder", () => {
    expect(maskTrailing4("   ")).toBe("–");
  });

  test("a value of exactly 4 characters is masked in full", () => {
    expect(maskTrailing4("1234")).toBe("••••");
  });

  test("a value shorter than 4 characters is masked in full", () => {
    expect(maskTrailing4("12")).toBe("••");
  });

  test("a normal IBAN-like value shows only the trailing 4 characters", () => {
    const iban = "DE89370400440532013000";
    const masked = maskTrailing4(iban);
    expect(masked).toBe("•".repeat(iban.length - 4) + "3000");
    expect(masked.endsWith("3000")).toBe(true);
  });

  test("a normal Tax-ID-like value shows only the trailing 4 characters", () => {
    const masked = maskTrailing4("86095742719");
    expect(masked).toBe("•".repeat(7) + "2719");
  });

  test("trims surrounding whitespace before masking", () => {
    expect(maskTrailing4("  1234567  ")).toBe("•".repeat(3) + "4567");
  });

  test("never returns the full original value", () => {
    const original = "DE89370400440532013000";
    expect(maskTrailing4(original)).not.toBe(original);
    expect(maskTrailing4(original)).not.toContain(original.slice(0, 19));
  });
});
