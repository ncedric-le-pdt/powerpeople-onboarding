import { describe, expect, test, vi, beforeEach } from "vitest";
import { processInvitationForApplicant } from "@/lib/zvoove/invitation/targeted-processing-service";

vi.mock("server-only", () => ({}));

const fromMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: fromMock }),
}));

const checkConfigMock = vi.fn();
const processInvitationMock = vi.fn();
vi.mock("@/lib/zvoove/invitation/processing-service", () => ({
  checkZvooveInvitationEmailConfig: () => checkConfigMock(),
  processZvooveInvitation: (...args: unknown[]) => processInvitationMock(...args),
}));

const reconcileMock = vi.fn();
vi.mock("@/lib/zvoove/invitation/reconciliation-service", () => ({
  reconcileZvooveInvitations: (...args: unknown[]) => reconcileMock(...args),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const INBOUND_ID = "22222222-2222-2222-2222-222222222222";
const INVITATION_ID = "33333333-3333-3333-3333-333333333333";

/**
 * Chainable, thenable .from(table).select(cols).eq(a,b)[.eq(c,d)] stub —
 * mirrors Supabase's real query builder, which is awaitable at any
 * point in the chain (a call site may add one .eq() or two; both must
 * resolve to the same fixed { data, error } result).
 */
function selectResult(rows: unknown[] | null, error: { code?: string } | null = null) {
  const result = { data: rows, error };
  const node: Record<string, unknown> = {
    select: () => node,
    eq: () => node,
    then: (onFulfilled: (v: typeof result) => unknown) => Promise.resolve(result).then(onFulfilled),
  };
  return node;
}

beforeEach(() => {
  vi.clearAllMocks();
  checkConfigMock.mockReturnValue({ configured: true });
});

describe("processInvitationForApplicant", () => {
  test("not_configured when email env vars are missing — never even reads the applicant", async () => {
    checkConfigMock.mockReturnValue({ configured: false, missing: ["RESEND_API_KEY"] });

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "not_configured" });
    expect(fromMock).not.toHaveBeenCalled();
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  test("not_eligible when the applicant does not exist", async () => {
    fromMock.mockReturnValueOnce(selectResult([]));

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "not_eligible" });
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  test("not_eligible when the applicant exists but is not in_progress (e.g. submitted)", async () => {
    fromMock.mockReturnValueOnce(selectResult([{ status: "submitted" }]));

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "not_eligible" });
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  test("not_eligible when in_progress but has no imported inbound candidate", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }])) // applicant lookup
      .mockReturnValueOnce(selectResult([])); // inbound lookup: none

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "not_eligible" });
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  test("internal_error (never not_eligible) when more than one imported inbound row references the applicant — ambiguous, must fail closed", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
      .mockReturnValueOnce(selectResult([{ id: "aaa" }, { id: "bbb" }]));

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "internal_error" });
    expect(reconcileMock).not.toHaveBeenCalled();
  });

  test("internal_error when the applicant lookup itself errors", async () => {
    fromMock.mockReturnValueOnce(selectResult(null, { code: "UNKNOWN" }));

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "internal_error" });
  });

  test("internal_error when reconciliation itself fails", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
      .mockReturnValueOnce(selectResult([{ id: INBOUND_ID }]));
    reconcileMock.mockResolvedValueOnce({ success: false });

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "internal_error" });
    expect(processInvitationMock).not.toHaveBeenCalled();
  });

  test("internal_error (never not_eligible) when eligible + reconciliation succeeds but the target's own invitation row still cannot be found", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
      .mockReturnValueOnce(selectResult([{ id: INBOUND_ID }]))
      .mockReturnValueOnce(selectResult([])); // invitation lookup: none, despite successful reconcile
    reconcileMock.mockResolvedValueOnce({ success: true, createdCount: 1 });

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "internal_error" });
    expect(processInvitationMock).not.toHaveBeenCalled();
  });

  test("already_sent when the resolved invitation is already terminal — never delegates to the processor", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
      .mockReturnValueOnce(selectResult([{ id: INBOUND_ID }]))
      .mockReturnValueOnce(selectResult([{ id: INVITATION_ID, status: "sent" }]));
    reconcileMock.mockResolvedValueOnce({ success: true, createdCount: 0 });

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "already_sent" });
    expect(processInvitationMock).not.toHaveBeenCalled();
  });

  test("blocked_data when the resolved invitation is blocked_data — never delegates to the processor", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
      .mockReturnValueOnce(selectResult([{ id: INBOUND_ID }]))
      .mockReturnValueOnce(selectResult([{ id: INVITATION_ID, status: "blocked_data" }]));
    reconcileMock.mockResolvedValueOnce({ success: true, createdCount: 0 });

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "blocked_data" });
    expect(processInvitationMock).not.toHaveBeenCalled();
  });

  test.each(["pending", "failed", "claimed"])(
    "delegates to processZvooveInvitation with exactly the resolved invitation id when status is '%s'",
    async (status) => {
      fromMock
        .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
        .mockReturnValueOnce(selectResult([{ id: INBOUND_ID }]))
        .mockReturnValueOnce(selectResult([{ id: INVITATION_ID, status }]));
      reconcileMock.mockResolvedValueOnce({ success: true, createdCount: 1 });
      processInvitationMock.mockResolvedValueOnce({ outcome: "sent" });

      const result = await processInvitationForApplicant(APPLICANT_ID);

      expect(processInvitationMock).toHaveBeenCalledWith(INVITATION_ID);
      expect(processInvitationMock).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ outcome: "sent" });
    },
  );

  test("propagates every processZvooveInvitation outcome verbatim — no reinterpretation", async () => {
    fromMock
      .mockReturnValueOnce(selectResult([{ status: "in_progress" }]))
      .mockReturnValueOnce(selectResult([{ id: INBOUND_ID }]))
      .mockReturnValueOnce(selectResult([{ id: INVITATION_ID, status: "pending" }]));
    reconcileMock.mockResolvedValueOnce({ success: true, createdCount: 1 });
    processInvitationMock.mockResolvedValueOnce({ outcome: "failed", errorCode: "provider_error" });

    const result = await processInvitationForApplicant(APPLICANT_ID);

    expect(result).toEqual({ outcome: "failed", errorCode: "provider_error" });
  });
});
