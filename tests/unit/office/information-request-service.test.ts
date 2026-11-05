import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock, sendMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), sendMock: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));
vi.mock("@/lib/email/send-information-request-email", () => ({ sendInformationRequestEmail: sendMock }));

import {
  createOfficeInformationRequest,
  getOfficeApplicantInformationRequests,
  resolveOfficeInformationRequest,
  retryOfficeInformationRequestDelivery,
} from "@/lib/office/information-request-service";

const APPLICANT = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const REQUEST = "44444444-4444-4444-8444-444444444444";
const DELIVERY = "55555555-5555-4555-8555-555555555555";
const EXPIRES = "2026-11-19T10:00:00.000Z";

const CREATED = {
  outcome: "created",
  request_id: REQUEST,
  delivery_id: DELIVERY,
  recipient_email: "anna@example.invalid",
  expires_at: EXPIRES,
  workflow_transitioned: true,
};

const INPUT = { applicantId: APPLICANT, message: "  Bitte Steuer-ID  ", requestKey: "key-1", officeUserId: USER, officeBranch: "Mannheim" as const };

function rpcByName(handlers: Record<string, unknown>) {
  rpcMock.mockImplementation(async (name: string) => {
    if (!(name in handlers)) throw new Error(`unexpected rpc ${name}`);
    return handlers[name];
  });
}

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  rpcMock.mockReset();
  sendMock.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.invalid";
});

const finalizeCalls = () => rpcMock.mock.calls.filter(([name]) => name === "office_finalize_information_request_delivery").map(([, args]) => args);

describe("createOfficeInformationRequest", () => {
  test("creates, sends the link, and records sent only after the provider accepted", async () => {
    rpcByName({
      office_create_information_request: { data: [CREATED], error: null },
      office_finalize_information_request_delivery: { data: "recorded", error: null },
    });
    sendMock.mockResolvedValue({ status: "accepted", messageId: "msg_1" });

    const result = await createOfficeInformationRequest(INPUT);

    expect(result).toEqual({
      success: true,
      requestId: REQUEST,
      delivery: "sent",
      workflow: { status: "missing_info_requested", newClarificationReason: "Bitte Steuer-ID" },
    });
    const createArgs = rpcMock.mock.calls[0][1];
    expect(createArgs).toMatchObject({ p_message: "Bitte Steuer-ID", p_request_key: "key-1", p_office_branch: "Mannheim" });
    // Only the SHA-256 hash is stored, never the raw token that goes into the link.
    expect(createArgs.p_token_hash).toMatch(/^[0-9a-f]{64}$/);
    const mail = sendMock.mock.calls[0][0];
    const rawToken = mail.responseUrl.split("/rueckfrage/")[1];
    expect(rawToken).toBeTruthy();
    expect(JSON.stringify(createArgs)).not.toContain(rawToken);
    expect(mail).toMatchObject({ message: "Bitte Steuer-ID", recipientEmail: "anna@example.invalid", idempotencyKey: `information-request:${DELIVERY}` });
    expect(finalizeCalls()).toEqual([
      { p_delivery_id: DELIVERY, p_office_user_id: USER, p_outcome: "sent", p_provider_message_id: "msg_1", p_error_code: null },
    ]);
  });

  test("a rejected email is recorded as failed, never as sent; the request itself stays", async () => {
    rpcByName({
      office_create_information_request: { data: [CREATED], error: null },
      office_finalize_information_request_delivery: { data: "recorded", error: null },
    });
    sendMock.mockResolvedValue({ status: "rejected", code: "validation_error" });

    const result = await createOfficeInformationRequest(INPUT);

    expect(result).toMatchObject({ success: true, requestId: REQUEST, delivery: "failed" });
    expect(finalizeCalls()).toEqual([
      { p_delivery_id: DELIVERY, p_office_user_id: USER, p_outcome: "failed", p_provider_message_id: null, p_error_code: "validation_error" },
    ]);
  });

  test("an uncertain outcome is recorded as unknown", async () => {
    rpcByName({
      office_create_information_request: { data: [CREATED], error: null },
      office_finalize_information_request_delivery: { data: "recorded", error: null },
    });
    sendMock.mockResolvedValue({ status: "unknown", code: "SEND_THREW" });
    expect(await createOfficeInformationRequest(INPUT)).toMatchObject({ delivery: "unknown" });
    expect(finalizeCalls()[0]).toMatchObject({ p_outcome: "unknown", p_error_code: "SEND_THREW" });
  });

  test("provider accepted but recording failed: never reported as sent", async () => {
    rpcByName({
      office_create_information_request: { data: [CREATED], error: null },
      office_finalize_information_request_delivery: { data: null, error: { code: "XX000" } },
    });
    sendMock.mockResolvedValue({ status: "accepted", messageId: "msg_1" });
    expect(await createOfficeInformationRequest(INPUT)).toMatchObject({ success: true, delivery: "not_recorded" });
  });

  test("a missing application URL fails the delivery without calling the provider", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    rpcByName({
      office_create_information_request: { data: [CREATED], error: null },
      office_finalize_information_request_delivery: { data: "recorded", error: null },
    });
    expect(await createOfficeInformationRequest(INPUT)).toMatchObject({ delivery: "failed" });
    expect(sendMock).not.toHaveBeenCalled();
    expect(finalizeCalls()[0]).toMatchObject({ p_outcome: "failed", p_error_code: "INVALID_URL_CONFIG" });
  });

  test("a repeat of the same request key returns the existing request and sends nothing", async () => {
    rpcByName({
      office_create_information_request: {
        data: [{ outcome: "duplicate_request", request_id: REQUEST, delivery_id: null, recipient_email: null, expires_at: null, workflow_transitioned: null }],
        error: null,
      },
    });
    expect(await createOfficeInformationRequest(INPUT)).toEqual({ success: true, requestId: REQUEST, delivery: null, workflow: null });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("reports no workflow change when the status was left alone", async () => {
    rpcByName({
      office_create_information_request: { data: [{ ...CREATED, workflow_transitioned: false }], error: null },
      office_finalize_information_request_delivery: { data: "recorded", error: null },
    });
    sendMock.mockResolvedValue({ status: "accepted", messageId: null });
    expect(await createOfficeInformationRequest(INPUT)).toMatchObject({ workflow: null });
  });

  test.each(["", "   \n"])("an empty message %j is rejected before the database", async (message) => {
    const result = await createOfficeInformationRequest({ ...INPUT, message });
    expect(result).toMatchObject({ success: false });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("an over-long message is rejected before the database", async () => {
    expect(await createOfficeInformationRequest({ ...INPUT, message: "x".repeat(2001) })).toMatchObject({ success: false });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test.each([
    ["missing_email", "E-Mail-Adresse"],
    ["invalid_email", "E-Mail-Adresse"],
  ])("outcome %s becomes a clear Office error and sends nothing", async (outcome, fragment) => {
    rpcByName({ office_create_information_request: { data: [{ outcome, request_id: null }], error: null } });
    const result = await createOfficeInformationRequest(INPUT);
    expect(result).toMatchObject({ success: false });
    expect((result as { error: string }).error).toContain(fragment);
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("not found (also another branch) and not submitted map to specific messages; others stay generic and leak nothing", async () => {
    rpcByName({ office_create_information_request: { data: null, error: { code: "P0002", message: "applicant not found" } } });
    expect(await createOfficeInformationRequest(INPUT)).toEqual({ success: false, error: "Diese Bewerber:in wurde nicht gefunden." });
    rpcByName({ office_create_information_request: { data: null, error: { code: "P0003", message: "x" } } });
    expect(await createOfficeInformationRequest(INPUT)).toEqual({ success: false, error: "Die Bewerbung wurde noch nicht eingereicht." });
    rpcByName({ office_create_information_request: { data: null, error: { code: "XX000", message: "secret detail Bitte Steuer-ID" } } });
    const generic = await createOfficeInformationRequest(INPUT);
    expect(generic).toMatchObject({ success: false });
    expect(JSON.stringify(generic)).not.toContain("secret detail");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("Steuer-ID");
  });
});

describe("retryOfficeInformationRequestDelivery", () => {
  const HISTORY_ROW = {
    request_id: REQUEST,
    message: "Original Nachricht",
    recipient_email: "anna@example.invalid",
    requested_by_name: "Office",
    created_at: "2026-11-05T09:00:00Z",
    token_expires_at: EXPIRES,
    delivery_status: "failed",
    delivery_attempts: 1,
    last_delivery_attempt_at: "2026-11-05T09:00:00Z",
    sent_at: null,
    last_error_code: "validation_error",
    answer: null,
    answered_at: null,
    resolved_at: null,
    resolved_by_name: null,
    status: "awaiting",
  };

  test("sends the stored message (not browser input) with a fresh token and records the outcome", async () => {
    rpcByName({
      office_get_applicant_information_requests: { data: [HISTORY_ROW], error: null },
      office_claim_information_request_redelivery: {
        data: [{ outcome: "claimed", delivery_id: DELIVERY, recipient_email: "anna@example.invalid", expires_at: EXPIRES }],
        error: null,
      },
      office_finalize_information_request_delivery: { data: "recorded", error: null },
    });
    sendMock.mockResolvedValue({ status: "accepted", messageId: "msg_2" });

    const result = await retryOfficeInformationRequestDelivery({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Mannheim" });

    expect(result).toEqual({ success: true, delivery: "sent" });
    expect(sendMock.mock.calls[0][0]).toMatchObject({ message: "Original Nachricht", idempotencyKey: `information-request:${DELIVERY}` });
    expect(finalizeCalls()[0]).toMatchObject({ p_outcome: "sent", p_provider_message_id: "msg_2" });
  });

  test("a request that is not in this branch's history is not found and nothing is sent", async () => {
    rpcByName({ office_get_applicant_information_requests: { data: [], error: null } });
    expect(await retryOfficeInformationRequestDelivery({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Mannheim" })).toMatchObject({ success: false });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test.each([
    ["in_flight", "gerade gesendet"],
    ["not_retryable", "nicht erneut gesendet"],
  ])("outcome %s sends nothing", async (outcome, fragment) => {
    rpcByName({
      office_get_applicant_information_requests: { data: [HISTORY_ROW], error: null },
      office_claim_information_request_redelivery: { data: [{ outcome }], error: null },
    });
    const result = await retryOfficeInformationRequestDelivery({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Mannheim" });
    expect((result as { error: string }).error).toContain(fragment);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe("history and resolving", () => {
  test("maps history rows and flags an expired, unanswered link", async () => {
    rpcByName({
      office_get_applicant_information_requests: {
        data: [
          { request_id: "a", message: "m", recipient_email: "x@example.invalid", requested_by_name: null, created_at: "c", token_expires_at: "2000-01-01T00:00:00Z", delivery_status: "sent", delivery_attempts: 1, last_delivery_attempt_at: null, sent_at: null, last_error_code: null, answer: null, answered_at: null, resolved_at: null, resolved_by_name: null, status: "awaiting" },
          { request_id: "b", message: "m", recipient_email: "x@example.invalid", requested_by_name: null, created_at: "c", token_expires_at: "2000-01-01T00:00:00Z", delivery_status: "sent", delivery_attempts: 1, last_delivery_attempt_at: null, sent_at: null, last_error_code: null, answer: "ok", answered_at: "2000-01-01T00:00:00Z", resolved_at: null, resolved_by_name: null, status: "answered" },
        ],
        error: null,
      },
    });
    const entries = await getOfficeApplicantInformationRequests(APPLICANT, "Mannheim");
    expect(entries.map((e) => [e.requestId, e.status, e.linkExpired])).toEqual([
      ["a", "awaiting", true],
      ["b", "answered", false],
    ]);
  });

  test("a failing history read throws for the error boundary instead of looking empty", async () => {
    rpcByName({ office_get_applicant_information_requests: { data: null, error: { code: "XX000" } } });
    await expect(getOfficeApplicantInformationRequests(APPLICANT, "Mannheim")).rejects.toThrow();
  });

  test("resolve maps not found and not answered to specific messages", async () => {
    rpcByName({ office_resolve_information_request: { data: [{ outcome: "resolved" }], error: null } });
    expect(await resolveOfficeInformationRequest({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Mannheim" })).toEqual({ success: true });
    rpcByName({ office_resolve_information_request: { data: null, error: { code: "P0003" } } });
    expect(await resolveOfficeInformationRequest({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Mannheim" })).toEqual({ success: false, error: "Die Anfrage wurde noch nicht beantwortet." });
    rpcByName({ office_resolve_information_request: { data: null, error: { code: "P0002" } } });
    expect(await resolveOfficeInformationRequest({ applicantId: APPLICANT, requestId: REQUEST, officeUserId: USER, officeBranch: "Mannheim" })).toMatchObject({ success: false });
  });
});
