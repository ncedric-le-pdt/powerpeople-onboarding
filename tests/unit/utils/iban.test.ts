import { describe, expect, test } from "vitest";
import { formatIbanForDisplay, isValidIban, normalizeIban } from "@/lib/utils/iban";

describe("normalizeIban", () => {
  test("trims, strips internal whitespace, and uppercases", () => {
    expect(normalizeIban("  de89 3704 0044 0532 0130 00  ")).toBe(
      "DE89370400440532013000",
    );
  });

  test("empty input normalizes to empty string", () => {
    expect(normalizeIban("   ")).toBe("");
  });
});

describe("isValidIban", () => {
  test("accepts a valid German IBAN", () => {
    expect(isValidIban("DE89370400440532013000")).toBe(true);
  });

  test("accepts a valid non-German IBAN (UK) — no per-country table", () => {
    expect(isValidIban("GB29NWBK60161331926819")).toBe(true);
  });

  test("accepts a valid non-German IBAN (France)", () => {
    expect(isValidIban("FR1420041010050500013M02606")).toBe(true);
  });

  test("rejects a checksum-invalid IBAN (single mutated digit)", () => {
    expect(isValidIban("DE89370400440532013001")).toBe(false);
  });

  test("rejects malformed input (non-alphanumeric)", () => {
    expect(isValidIban("DE89-3704-0044-0532-0130-00")).toBe(false);
  });

  test("rejects input shorter than 15 characters", () => {
    expect(isValidIban("DE893704")).toBe(false);
  });

  test("rejects input longer than 34 characters", () => {
    expect(isValidIban("DE89370400440532013000".padEnd(35, "0"))).toBe(false);
  });

  test("rejects empty string", () => {
    expect(isValidIban("")).toBe(false);
  });
});

describe("formatIbanForDisplay", () => {
  test("groups in blocks of four, whatever the input spacing", () => {
    expect(formatIbanForDisplay("DE89370400440532013000")).toBe("DE89 3704 0044 0532 0130 00");
    expect(formatIbanForDisplay("DE89 3704 0044 0532 0130 00")).toBe("DE89 3704 0044 0532 0130 00");
  });

  test("null and blank stay null", () => {
    expect(formatIbanForDisplay(null)).toBeNull();
    expect(formatIbanForDisplay("   ")).toBeNull();
  });
});
