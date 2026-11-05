import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { buildInformationRequestUrl } from "@/lib/information-requests/links";
import {
  INFORMATION_REQUEST_TTL_DAYS,
  informationRequestExpiry,
  isWellFormedInformationRequestToken,
} from "@/lib/information-requests/config";
import { generateResumeToken } from "@/lib/applicants/tokens";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildInformationRequestUrl", () => {
  test("uses the configured application URL, without a trailing slash, and only the token", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.invalid///");
    expect(buildInformationRequestUrl("abc_DEF-123")).toBe("https://app.example.invalid/rueckfrage/abc_DEF-123");
  });

  test("fails closed without an application URL or without a token", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    expect(() => buildInformationRequestUrl("abc")).toThrow("NEXT_PUBLIC_APP_URL");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.invalid");
    expect(() => buildInformationRequestUrl("")).toThrow();
  });
});

describe("token format and expiry", () => {
  test("a generated token is well-formed, anything else is not", () => {
    expect(isWellFormedInformationRequestToken(generateResumeToken())).toBe(true);
    for (const bad of ["", "short", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}!`, `${"a".repeat(42)}/`, "VORSCHAU-NICHT-GUELTIG"]) {
      expect(isWellFormedInformationRequestToken(bad)).toBe(false);
    }
  });

  test("the link expires after the configured number of days", () => {
    const now = new Date("2026-11-05T10:00:00Z");
    expect(informationRequestExpiry(now).getTime() - now.getTime()).toBe(INFORMATION_REQUEST_TTL_DAYS * 24 * 3600 * 1000);
  });
});
