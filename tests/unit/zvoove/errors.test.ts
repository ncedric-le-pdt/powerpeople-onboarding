import { describe, expect, test } from "vitest";
import { isAmbiguousZvooveError, isDefinitiveRejection, zvooveError } from "@/lib/zvoove/errors";

describe("isAmbiguousZvooveError — Ticket T11 (pre-commit review correction)", () => {
  test.each(["timeout", "network_error", "server_error", "unexpected_status"] as const)(
    "%s is ambiguous — a write may have committed",
    (code) => {
      expect(isAmbiguousZvooveError(zvooveError(code))).toBe(true);
    },
  );

  test.each(["unauthorized", "forbidden", "not_found", "rate_limited", "configuration_error", "invalid_response"] as const)(
    "%s is definitive — the request was rejected before any mutation could occur",
    (code) => {
      expect(isAmbiguousZvooveError(zvooveError(code))).toBe(false);
    },
  );

  test("a 500 response is NOT treated as a clean failure merely because an HTTP response exists", () => {
    expect(isAmbiguousZvooveError(zvooveError("server_error", 500))).toBe(true);
  });

  test("a 503 response is likewise ambiguous", () => {
    expect(isAmbiguousZvooveError(zvooveError("server_error", 503))).toBe(true);
  });
});

describe("definitive rejections (400 / 413 / 415 / 422) versus uncertain outcomes", () => {
  test.each([400, 413, 415, 422])("unexpected_status %i is a definitive rejection, never ambiguous", (status) => {
    const error = zvooveError("unexpected_status", status);
    expect(isDefinitiveRejection(error)).toBe(true);
    expect(isAmbiguousZvooveError(error)).toBe(false);
  });

  test.each([402, 405, 408, 409, 410, 418, 302])("unexpected_status %i stays ambiguous — no pre-persistence guarantee", (status) => {
    const error = zvooveError("unexpected_status", status);
    expect(isDefinitiveRejection(error)).toBe(false);
    expect(isAmbiguousZvooveError(error)).toBe(true);
  });

  test("unexpected_status without a status stays ambiguous", () => {
    expect(isAmbiguousZvooveError(zvooveError("unexpected_status"))).toBe(true);
  });

  test.each([500, 502, 503, 504])("server_error %i is never treated as a definitive rejection", (status) => {
    const error = zvooveError("server_error", status);
    expect(isDefinitiveRejection(error)).toBe(false);
    expect(isAmbiguousZvooveError(error)).toBe(true);
  });

  test.each(["timeout", "network_error"] as const)("%s is never a definitive rejection", (code) => {
    expect(isDefinitiveRejection(zvooveError(code))).toBe(false);
    expect(isAmbiguousZvooveError(zvooveError(code))).toBe(true);
  });
});
