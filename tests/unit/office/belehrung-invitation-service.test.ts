import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock, sendEmailMock, modeMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  sendEmailMock: vi.fn(),
  modeMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));
vi.mock("@/lib/email/send-belehrung-invitation-email", () => ({ sendBelehrungInvitationEmail: sendEmailMock }));
vi.mock("@/lib/belehrungen/config", async () => {
  const actual = await vi.importActual<typeof import("@/lib/belehrungen/config")>("@/lib/belehrungen/config");
  return { ...actual, resolveBelehrungenSendMode: modeMock };
});

import {
  attemptBelehrungInvitation,
  attemptBulkBelehrungInvitations,
  validateBelehrungInvitationToken,
} from "@/lib/office/belehrung-invitation-service";

const APPLICANT = "11111111-1111-1111-1111-111111111111";
const INPUT = { applicantId: APPLICANT, kind: "initial" as const, requestKey: "key-1", officeUserId: "u1", officeBranch: "Mannheim" as const };

const CLAIMED = {
  outcome: "claimed",
  send_id: "send-1",
  recipient_email: "erika@example.invalid",
  first_name: "Erika",
  expires_at: "2099-01-01T00:00:00Z",
  retry_after_seconds: null,
};

function rpcByName(handlers: Record<string, unknown>) {
  rpcMock.mockImplementation(async (name: string) => {
    const value = handlers[name];
    return typeof value === "function" ? value() : (value ?? { data: null, error: { code: "X" } });
  });
}

beforeEach(() => {
  rpcMock.mockReset();
  sendEmailMock.mockReset();
  modeMock.mockReset();
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.invalid";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("off mode", () => {
  test("touches neither the database nor the email provider", async () => {
    modeMock.mockReturnValue("off");
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "sending_disabled" });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe("preview mode", () => {
  beforeEach(() => modeMock.mockReturnValue("preview"));

  test("never sends, never claims or mints a token; the preview link is not a token", async () => {
    rpcByName({
      office_record_belehrung_invitation_preview: { data: [{ outcome: "ok", recipient_email: "erika@example.invalid", first_name: "Erika" }], error: null },
    });
    const result = await attemptBelehrungInvitation(INPUT);
    expect(result.outcome).toBe("prepared_preview");
    expect(result.preview?.text).toContain("/belehrungen/start/VORSCHAU-NICHT-GUELTIG");
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual(["office_record_belehrung_invitation_preview"]);
    expect(JSON.stringify(rpcMock.mock.calls)).not.toContain("p_token_hash");
  });

  test("ineligible employees are reported with their reason and get no preview", async () => {
    rpcByName({ office_record_belehrung_invitation_preview: { data: [{ outcome: "missing_email", recipient_email: null, first_name: null }], error: null } });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "missing_email" });
  });
});

describe("live mode (flow: claim -> send -> finalize)", () => {
  beforeEach(() => modeMock.mockReturnValue("live"));

  test("provider acceptance finalizes as 'sent' with the message id; the raw token is only in the email, the hash in the claim", async () => {
    rpcByName({
      office_claim_belehrung_invitation: { data: [CLAIMED], error: null },
      office_finalize_belehrung_send: { data: "recorded", error: null },
    });
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "msg_9" });

    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "sent" });

    const claimArgs = rpcMock.mock.calls[0][1];
    expect(claimArgs.p_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(claimArgs.p_request_key).toBe("key-1");
    const email = sendEmailMock.mock.calls[0][0];
    const rawToken = decodeURIComponent(email.linkUrl.split("/belehrungen/start/")[1]);
    expect(rawToken.length).toBeGreaterThanOrEqual(40);
    expect(JSON.stringify(rpcMock.mock.calls)).not.toContain(rawToken);
    expect(email.idempotencyKey).toBe("belehrung-invitation:send-1");
    expect(email.linkUrl).not.toContain(APPLICANT);
    expect(rpcMock.mock.calls[1]).toEqual([
      "office_finalize_belehrung_send",
      { p_send_id: "send-1", p_office_user_id: "u1", p_outcome: "sent", p_provider_message_id: "msg_9", p_error_code: null },
    ]);
  });

  test("every attempt mints a different token", async () => {
    rpcByName({ office_claim_belehrung_invitation: { data: [CLAIMED], error: null }, office_finalize_belehrung_send: { data: "recorded", error: null } });
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m" });
    await attemptBelehrungInvitation(INPUT);
    await attemptBelehrungInvitation(INPUT);
    const hashes = rpcMock.mock.calls.filter((c) => c[0] === "office_claim_belehrung_invitation").map((c) => c[1].p_token_hash);
    expect(new Set(hashes).size).toBe(2);
  });

  test("confirmed rejection finalizes 'failed' and is not retried", async () => {
    rpcByName({ office_claim_belehrung_invitation: { data: [CLAIMED], error: null }, office_finalize_belehrung_send: { data: "recorded", error: null } });
    sendEmailMock.mockResolvedValue({ status: "rejected", code: "validation_error" });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "delivery_failed" });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(rpcMock.mock.calls[1][1]).toMatchObject({ p_outcome: "failed", p_error_code: "validation_error" });
  });

  test("uncertain delivery finalizes 'unknown', is reported as unclear and is NOT retried", async () => {
    rpcByName({ office_claim_belehrung_invitation: { data: [CLAIMED], error: null }, office_finalize_belehrung_send: { data: "recorded", error: null } });
    sendEmailMock.mockResolvedValue({ status: "unknown", code: "SEND_THREW" });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "delivery_unknown" });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(rpcMock.mock.calls[1][1]).toMatchObject({ p_outcome: "unknown" });
  });

  test("accepted but not recordable: reported as sent_unrecorded, never as a clean success", async () => {
    rpcByName({
      office_claim_belehrung_invitation: { data: [CLAIMED], error: null },
      office_finalize_belehrung_send: { data: null, error: { code: "08006" } },
    });
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m" });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "sent_unrecorded" });
  });

  test("a link revoked while the email was in flight is reported", async () => {
    rpcByName({ office_claim_belehrung_invitation: { data: [CLAIMED], error: null }, office_finalize_belehrung_send: { data: "revoked", error: null } });
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m" });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "sent_link_revoked" });
  });

  test.each(["duplicate_request", "in_flight", "rate_limited", "already_invited", "not_invited", "missing_email", "invalid_email", "not_eligible"])(
    "claim outcome %s sends nothing",
    async (outcome) => {
      rpcByName({ office_claim_belehrung_invitation: { data: [{ ...CLAIMED, outcome, send_id: null }], error: null } });
      await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome });
      expect(sendEmailMock).not.toHaveBeenCalled();
      expect(rpcMock).toHaveBeenCalledTimes(1);
    },
  );

  test("cooldown carries the remaining time and sends nothing", async () => {
    rpcByName({ office_claim_belehrung_invitation: { data: [{ ...CLAIMED, outcome: "cooldown", send_id: null, retry_after_seconds: 420 }], error: null } });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "cooldown", retryAfterSeconds: 420 });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("the database gate (P0005) and unknown employees map to safe outcomes", async () => {
    rpcByName({ office_claim_belehrung_invitation: { data: null, error: { code: "P0005" } } });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "sending_disabled" });
    rpcByName({ office_claim_belehrung_invitation: { data: null, error: { code: "P0002" } } });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "not_found" });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("bulk: one claim and email per employee with per-employee request keys; a rate limit stops the rest", async () => {
    let n = 0;
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "office_claim_belehrung_invitation") {
        n += 1;
        return { data: [n === 2 ? { ...CLAIMED, outcome: "rate_limited", send_id: null } : { ...CLAIMED, send_id: `s${n}` }], error: null };
      }
      return { data: "recorded", error: null };
    });
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m" });
    const results = await attemptBulkBelehrungInvitations({
      applicantIds: ["a", "b", "c"],
      bulkRequestKey: "bulk",
      officeUserId: "u1",
      officeBranch: "Mannheim",
    });
    expect(results.map((r) => r.result.outcome)).toEqual(["sent", "rate_limited", "rate_limited"]);
    const keys = rpcMock.mock.calls.filter((c) => c[0] === "office_claim_belehrung_invitation").map((c) => c[1].p_request_key);
    expect(keys).toEqual(["bulk:a", "bulk:b"]);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });
});

describe("token validation", () => {
  test("hashes server-side: the raw token never reaches the database", async () => {
    rpcMock.mockResolvedValue({ data: "valid", error: null });
    await expect(validateBelehrungInvitationToken("raw-token-value")).resolves.toBe("valid");
    const args = rpcMock.mock.calls[0][1];
    expect(args.p_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(args)).not.toContain("raw-token-value");
  });

  test("unexpected answers and oversize input are invalid", async () => {
    rpcMock.mockResolvedValue({ data: "surprise", error: null });
    await expect(validateBelehrungInvitationToken("x")).resolves.toBe("invalid");
    await expect(validateBelehrungInvitationToken("x".repeat(500))).resolves.toBe("invalid");
    await expect(validateBelehrungInvitationToken("")).resolves.toBe("invalid");
  });
});

describe("historical (paper) employees", () => {
  beforeEach(() => modeMock.mockReturnValue("live"));

  test("the confirmation is passed to the claim only when given, and defaults to false", async () => {
    rpcByName({
      office_claim_belehrung_invitation: { data: [CLAIMED], error: null },
      office_finalize_belehrung_send: { data: "recorded", error: null },
    });
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m" });

    await attemptBelehrungInvitation(INPUT);
    await attemptBelehrungInvitation({ ...INPUT, requestKey: "key-2", historicalConfirmed: true });

    const claims = rpcMock.mock.calls.filter((c) => c[0] === "office_claim_belehrung_invitation").map((c) => c[1]);
    expect(claims[0].p_historical_confirmed).toBe(false);
    expect(claims[1].p_historical_confirmed).toBe(true);
  });

  test("an unconfirmed historical first invitation is a skipped outcome and sends nothing", async () => {
    rpcByName({
      office_claim_belehrung_invitation: {
        data: [{ outcome: "historical_unconfirmed", send_id: null, recipient_email: null, first_name: null, expires_at: null, retry_after_seconds: null }],
        error: null,
      },
    });
    await expect(attemptBelehrungInvitation(INPUT)).resolves.toEqual({ outcome: "historical_unconfirmed" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual(["office_claim_belehrung_invitation"]);
  });

  test("a bulk never carries the confirmation, so no historical employee in a bulk is invited", async () => {
    rpcByName({
      office_claim_belehrung_invitation: {
        data: [{ outcome: "historical_unconfirmed", send_id: null, recipient_email: null, first_name: null, expires_at: null, retry_after_seconds: null }],
        error: null,
      },
    });
    const results = await attemptBulkBelehrungInvitations({
      applicantIds: ["a1", "a2"],
      bulkRequestKey: "bulk",
      officeUserId: "u1",
      officeBranch: "Mannheim",
    });
    expect(results.map((r) => r.result.outcome)).toEqual(["historical_unconfirmed", "historical_unconfirmed"]);
    for (const call of rpcMock.mock.calls) expect(call[1].p_historical_confirmed).toBe(false);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});
