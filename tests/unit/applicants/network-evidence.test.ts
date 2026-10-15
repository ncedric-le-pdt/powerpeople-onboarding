import { describe, expect, test } from "vitest";
import {
  MAX_USER_AGENT_SENT_LENGTH,
  extractNetworkEvidence,
  isNetworkEvidenceCollectionEnabled,
} from "@/lib/applicants/network-evidence";

const headersOf = (entries: Record<string, string>) => ({
  get: (name: string) => entries[name.toLowerCase()] ?? null,
});

describe("extractNetworkEvidence", () => {
  test("takes the address from X-Real-IP only (IPv4 and IPv6)", () => {
    expect(extractNetworkEvidence(headersOf({ "x-real-ip": "203.0.113.7", "user-agent": "UA/1" }))).toEqual({
      clientIp: "203.0.113.7",
      userAgent: "UA/1",
    });
    expect(extractNetworkEvidence(headersOf({ "x-real-ip": "2001:db8::1" })).clientIp).toBe("2001:db8::1");
  });

  test("never uses X-Forwarded-For, in any position", () => {
    expect(extractNetworkEvidence(headersOf({ "x-forwarded-for": "198.51.100.9, 203.0.113.7" })).clientIp).toBeNull();
    // A forged leftmost value is ignored even when X-Real-IP is present.
    expect(
      extractNetworkEvidence(headersOf({ "x-forwarded-for": "198.51.100.9", "x-real-ip": "203.0.113.7" })).clientIp,
    ).toBe("203.0.113.7");
  });

  test("a malformed or ambiguous X-Real-IP yields no address", () => {
    for (const value of ["", "not-an-ip", "203.0.113.7, 198.51.100.9", "203.0.113.7:443", "999.1.1.1", "1".repeat(60)]) {
      expect(extractNetworkEvidence(headersOf({ "x-real-ip": value })).clientIp).toBeNull();
    }
    expect(extractNetworkEvidence(headersOf({})).clientIp).toBeNull();
  });

  test("the User-Agent is bounded and an empty one is absent", () => {
    const long = "x".repeat(MAX_USER_AGENT_SENT_LENGTH + 500);
    expect(extractNetworkEvidence(headersOf({ "user-agent": long })).userAgent).toHaveLength(MAX_USER_AGENT_SENT_LENGTH);
    expect(extractNetworkEvidence(headersOf({ "user-agent": "   " })).userAgent).toBeNull();
    expect(extractNetworkEvidence(headersOf({})).userAgent).toBeNull();
  });
});

describe("isNetworkEvidenceCollectionEnabled", () => {
  test("is off unless the variable is exactly 'true'", () => {
    expect(isNetworkEvidenceCollectionEnabled({})).toBe(false);
    for (const value of ["", "1", "TRUE", "True", "yes", "false", " true"]) {
      expect(isNetworkEvidenceCollectionEnabled({ SUBMISSION_NETWORK_EVIDENCE_ENABLED: value })).toBe(false);
    }
    expect(isNetworkEvidenceCollectionEnabled({ SUBMISSION_NETWORK_EVIDENCE_ENABLED: "true" })).toBe(true);
  });
});
