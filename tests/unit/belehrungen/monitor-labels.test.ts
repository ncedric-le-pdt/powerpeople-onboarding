import { describe, expect, test } from "vitest";
import {
  INVITATION_STATE_LABELS,
  OSH_PROBLEM_LABELS,
  describeInvitationError,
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
