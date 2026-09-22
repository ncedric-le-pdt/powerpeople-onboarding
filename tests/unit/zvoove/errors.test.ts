import { describe, expect, test } from "vitest";
import { isAmbiguousZvooveError, zvooveError } from "@/lib/zvoove/errors";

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
