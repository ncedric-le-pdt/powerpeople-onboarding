import { describe, expect, test } from "vitest";
import {
  INVITATION_STATE_LABELS,
  OSH_PROBLEM_LABELS,
  OSH_BLOCK_REASON_FALLBACK,
  describeInvitationError,
  describeOshBlockReason,
  describeOshErrorCode,
  describeProviderSend,
  isIdentityRelated,
} from "@/lib/belehrungen/monitor-labels";

describe("provider send wording", () => {
  test("a provider acceptance is 'angenommen' and explicitly not a delivery confirmation", () => {
    const text = describeProviderSend({ sendKind: "initial", sendStatus: "sent", sendResolved: false });
    expect(text).toContain("angenommen");
    expect(text).toContain("Zustellung nicht bestätigt");
    expect(text).not.toMatch(/(^|\s)zugestellt/i);
    expect(INVITATION_STATE_LABELS.sent).not.toMatch(/zugestellt/i);
  });

  test("only a manual Office confirmation is called delivered", () => {
    expect(describeProviderSend({ sendKind: "initial", sendStatus: "sent", sendResolved: true })).toContain("Von Office als zugestellt bestätigt");
  });

  test.each([
    ["claimed", "Versand läuft"],
    ["failed", "abgelehnt"],
    ["unknown", "Ausgang unklar"],
  ] as const)("%s", (sendStatus, needle) => {
    expect(describeProviderSend({ sendKind: "resend", sendStatus, sendResolved: false })).toContain(needle);
  });

  test("no send at all is stated, not hidden", () => {
    expect(describeProviderSend({ sendKind: null, sendStatus: null, sendResolved: false })).toBe("Kein Versand protokolliert");
  });
});

describe("error information", () => {
  test("known codes get an explanation, unknown codes are shown as codes, null is nothing", () => {
    expect(describeInvitationError("MISSING_API_KEY_CONFIG")).toContain("E-Mail-Dienst");
    expect(describeInvitationError("SOMETHING_NEW")).toBe("Fehlercode: SOMETHING_NEW");
    expect(describeInvitationError(null)).toBeNull();
  });

  test.each([
    ["preread_http_404", /Mitarbeiter-ID nicht/],
    ["post_http_403", /Zugriff auf zvoove abgelehnt/],
    ["duplicate_remote_records", /mehrere identische/],
    ["conflicting_remote_record", /anderem Ende/],
    ["stale_claim", /unterbrochen/],
  ])("OSH code %s", (code, expected) => {
    expect(describeOshErrorCode(code)).toMatch(expected);
  });

  test("an unknown OSH code adds nothing invented", () => {
    expect(describeOshErrorCode("brand_new_code")).toBeNull();
    expect(describeOshErrorCode(null)).toBeNull();
  });

  test("every blocking reason has a title and an action, and none promises a retry control", () => {
    for (const value of Object.values(OSH_PROBLEM_LABELS)) {
      expect(value.title.length).toBeGreaterThan(0);
      expect(value.action.length).toBeGreaterThan(20);
      expect(value.action).not.toMatch(/Button|klicken/i);
    }
  });

  test("identity relation: changed identity, mismatch flag or a 404 from zvoove", () => {
    expect(isIdentityRelated({ reason: "identity_changed", errorCode: null, identityMismatch: false })).toBe(true);
    expect(isIdentityRelated({ reason: "export_failed", errorCode: null, identityMismatch: true })).toBe(true);
    expect(isIdentityRelated({ reason: "export_failed", errorCode: "preread_http_404", identityMismatch: false })).toBe(true);
    expect(isIdentityRelated({ reason: "mapping_missing", errorCode: null, identityMismatch: false })).toBe(false);
  });
});

describe("Package 3 block reasons", () => {
  test.each([
    ["identity_mismatch", /Personalnummer in zvoove passt nicht/],
    ["identity_unverified", /keine Personalnummer hinterlegt/],
    ["identity_name_match_unconfirmed", /Nur der Name stimmt überein/],
    ["identity_unresolvable", /nicht gefunden/],
  ])("%s has its own accurate sentence, classified as identity, without the raw code", (code, expected) => {
    const info = describeOshBlockReason(code)!;
    expect(info.kind).toBe("identity");
    expect(info.message).toMatch(expected);
    expect(info.message).not.toContain(code);
    expect(info.message.length).toBeLessThan(160);
  });

  test("a record that is not blocked has no block message", () => {
    expect(describeOshBlockReason(null)).toBeNull();
    expect(describeOshBlockReason("")).toBeNull();
  });

  test.each(["something_new", "IDENTITY_MISMATCH", "constructor", "__proto__", "toString"])(
    "unknown reason %s gets the safe fallback, never the raw value",
    (code) => {
      expect(describeOshBlockReason(code)).toEqual({ message: OSH_BLOCK_REASON_FALLBACK, kind: "unknown" });
    },
  );

  test("a known identity block marks the row identity-related; an unknown one does not claim a cause", () => {
    const base = { reason: "export_failed" as const, errorCode: null, identityMismatch: false };
    expect(isIdentityRelated({ ...base, blockReason: "identity_unverified" })).toBe(true);
    expect(isIdentityRelated({ ...base, blockReason: "something_new" })).toBe(false);
    expect(isIdentityRelated({ ...base, blockReason: null })).toBe(false);
  });
});

describe("Gesperrt", () => {
  test("has its own title, distinct from a failure, and mentions neither a code nor a retry button", () => {
    expect(OSH_PROBLEM_LABELS.blocked.title).toBe("Gesperrt");
    expect(OSH_PROBLEM_LABELS.blocked.title).not.toBe(OSH_PROBLEM_LABELS.export_failed.title);
    expect(OSH_PROBLEM_LABELS.blocked.action).not.toMatch(/identity_|_code/);
  });
});
