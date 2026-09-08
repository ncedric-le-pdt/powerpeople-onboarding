import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  computeMissingOrRejectedDocuments,
  runAutomaticReminders,
  previewMissingDocumentsForRequest,
  sendOfficeMissingDocumentsRequest,
} from "@/lib/applicants/reminder-service";

// "server-only" throws unconditionally outside a Next.js server bundle —
// neutralized the same way every other server-only unit test in this
// project already does (see tests/unit/office/applicant-detail-service.test.ts).
// Every vi.mock call below is hoisted above the imports above by
// Vitest's own transform, regardless of textual order.
vi.mock("server-only", () => ({}));

// isApplicantInOfficeBranch() (the new branch-ownership check ahead of
// previewMissingDocumentsForRequest/sendOfficeMissingDocumentsRequest)
// queries applicant_profiles.branch via supabase.from(...).select(...)
// .eq(...).maybeSingle() before either function does anything else — so
// createAdminClient's mock needs a `from` chain too, not just `rpc`.
// branchCheckMaybeSingleMock defaults (see beforeEach below) to a row
// whose branch matches "Mannheim", the officeBranch every call in this
// file passes, so that check passes through to the actual logic under
// test exactly as it did before this branch check existed.
const { rpcMock, branchCheckMaybeSingleMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  branchCheckMaybeSingleMock: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: branchCheckMaybeSingleMock,
        }),
      }),
    }),
  }),
}));

const loadApplicantDocumentsDraftMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/applicants/document-service", () => ({
  loadApplicantDocumentsDraft: loadApplicantDocumentsDraftMock,
}));

const createReminderRecoveryTokenMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/applicants/recovery-service", () => ({
  createReminderRecoveryToken: createReminderRecoveryTokenMock,
}));

const sendDocumentReminderEmailMock = vi.hoisted(() => vi.fn());
const sendOfficeMissingDocumentsRequestEmailMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/send-document-reminder-emails", () => ({
  sendDocumentReminderEmail: sendDocumentReminderEmailMock,
  sendOfficeMissingDocumentsRequestEmail: sendOfficeMissingDocumentsRequestEmailMock,
}));

// buildApplicantRecoveryUrl reads NEXT_PUBLIC_APP_URL, which is not set
// in this unit-test process — mocked to a fixed value rather than
// depending on ambient env configuration, matching this file's own
// "every collaborator is mocked, only reminder-service.ts's own logic
// is under test" posture.
vi.mock("@/lib/applicants/recovery-links", () => ({
  buildApplicantRecoveryUrl: (rawToken: string) => `https://example.invalid/onboarding/recover/${rawToken}`,
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

function requirement(overrides: Partial<{ id: string; documentType: string; isRequired: boolean; maxFiles: number }> = {}) {
  return {
    id: overrides.id ?? "req-identity",
    documentType: overrides.documentType ?? "identity_document",
    isRequired: overrides.isRequired ?? true,
    reason: null,
    dueAt: null,
    satisfiedAt: null,
    maxFiles: overrides.maxFiles ?? 2,
    openForPostSubmissionReupload: false,
  };
}

function document(overrides: Partial<{ requirementId: string; status: string }> = {}) {
  return {
    id: "doc-1",
    requirementId: overrides.requirementId ?? "req-identity",
    documentType: "identity_document",
    storagePath: "irrelevant",
    originalFilename: "file.pdf",
    mimeType: "application/pdf",
    fileSize: 100,
    status: overrides.status ?? "uploaded",
    uploadedAt: "2026-08-01T00:00:00Z",
    verifiedAt: null,
    rejectedAt: null,
    rejectionReason: null,
  };
}

beforeEach(() => {
  rpcMock.mockReset();
  loadApplicantDocumentsDraftMock.mockReset();
  createReminderRecoveryTokenMock.mockReset();
  sendDocumentReminderEmailMock.mockReset();
  sendOfficeMissingDocumentsRequestEmailMock.mockReset();
  branchCheckMaybeSingleMock.mockReset();
  branchCheckMaybeSingleMock.mockResolvedValue({ data: { branch: "Mannheim" }, error: null });
});

describe("computeMissingOrRejectedDocuments", () => {
  test("a requirement with no active document is missing", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toEqual([
      { requirementId: "req-identity", documentType: "identity_document", label: "Ausweisdokument" },
    ]);
  });

  test("a requirement whose only document is rejected is still missing", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "rejected" })],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toHaveLength(1);
    expect(result![0].documentType).toBe("identity_document");
  });

  test("a requirement with an uploaded document is not missing", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "uploaded" })],
      completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toEqual([]);
  });

  test("a requirement with a verified document is not missing", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "verified" })],
      completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toEqual([]);
  });

  test("a requirement stuck at pending_upload is still missing (mirrors get_document_completion's own rule)", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "pending_upload" })],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toHaveLength(1);
  });

  test("a requirement that is not visually required (raw isRequired=false, not inline-managed) is excluded", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement({ documentType: "some_future_optional_type", isRequired: false })],
      documents: [],
      completion: { requiredCount: 0, completedRequiredCount: 0, isComplete: true },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toEqual([]);
  });

  test("an inline-managed optional type (e.g. school_certificate) still counts as missing when unfulfilled — isVisuallyRequired, not raw isRequired", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement({ id: "req-school", documentType: "school_certificate", isRequired: false, maxFiles: 1 })],
      documents: [],
      completion: { requiredCount: 0, completedRequiredCount: 0, isComplete: true },
    });

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toEqual([
      { requirementId: "req-school", documentType: "school_certificate", label: "Schulbescheinigung" },
    ]);
  });

  test("returns null when the underlying draft load fails", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue(null);

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result).toBeNull();
  });
});

describe("runAutomaticReminders", () => {
  // claim: undefined uses the default "successfully claimed" stub;
  // null simulates claim_automatic_document_reminder returning zero
  // rows (already claimed/sent by another run — see that RPC's own
  // header comment for why this is a plain empty result, not a thrown
  // error).
  function mockRpc(options: {
    candidates: { applicant_id: string; email: string }[];
    claim?: { reminder_id: string } | null;
  }) {
    const claimRow = options.claim === undefined ? { reminder_id: "claim-1" } : options.claim;
    rpcMock.mockImplementation((name: string) => {
      if (name === "internal_list_automatic_reminder_candidates") {
        return Promise.resolve({ data: options.candidates, error: null });
      }
      if (name === "claim_automatic_document_reminder") {
        return Promise.resolve({ data: claimRow ? [claimRow] : [], error: null });
      }
      if (name === "finalize_automatic_document_reminder") {
        return Promise.resolve({ data: null, error: null });
      }
      throw new Error(`unexpected RPC: ${name}`);
    });
  }

  test("an empty candidate list sends nothing", async () => {
    mockRpc({ candidates: [] });

    const summary = await runAutomaticReminders();

    expect(summary).toEqual({
      candidateCount: 0,
      sentCount: 0,
      skippedNoMissingDocumentsCount: 0,
      skippedAlreadyClaimedCount: 0,
      failedCount: 0,
    });
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
  });

  test("a candidate with nothing missing is skipped — no claim attempted, nothing sent", async () => {
    mockRpc({ candidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "uploaded" })],
      completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
    });

    const summary = await runAutomaticReminders();

    expect(summary.skippedNoMissingDocumentsCount).toBe(1);
    expect(summary.sentCount).toBe(0);
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("claim_automatic_document_reminder", expect.anything());
  });

  test("a candidate with a missing document is claimed before anything is sent, then finalized as sent with a stable per-applicant idempotency key", async () => {
    mockRpc({
      candidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      claim: { reminder_id: "claim-1" },
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({
      success: true,
      rawToken: "raw-token",
      recoveryTokenId: "token-id",
    });
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    const summary = await runAutomaticReminders();

    expect(summary.sentCount).toBe(1);
    expect(rpcMock).toHaveBeenCalledWith(
      "claim_automatic_document_reminder",
      expect.objectContaining({
        p_applicant_id: APPLICANT_ID,
        p_recipient_email: "a@example.invalid",
        p_missing_document_types: ["identity_document"],
      }),
    );
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientEmail: "a@example.invalid",
        missingDocumentLabels: ["Ausweisdokument"],
        idempotencyKey: `automatic-document-reminder:${APPLICANT_ID}`,
      }),
    );
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_reminder_id: "claim-1", p_status: "sent", p_recovery_token_id: "token-id" }),
    );
    // The old, now-removed automatic path through office_record_document_reminder
    // must never be called for the automatic reminder type.
    expect(rpcMock).not.toHaveBeenCalledWith("office_record_document_reminder", expect.anything());
  });

  test("a candidate already claimed or sent by another run is skipped, not treated as a failure", async () => {
    mockRpc({
      candidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      claim: null,
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });

    const summary = await runAutomaticReminders();

    expect(summary.skippedAlreadyClaimedCount).toBe(1);
    expect(summary.sentCount).toBe(0);
    expect(summary.failedCount).toBe(0);
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
  });

  test("a failed send finalizes the claim as failed — this is what frees the applicant up for a future retry, not an unrecorded send", async () => {
    mockRpc({
      candidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      claim: { reminder_id: "claim-1" },
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({
      success: true,
      rawToken: "raw-token",
      recoveryTokenId: "token-id",
    });
    sendDocumentReminderEmailMock.mockResolvedValue({ success: false, error: "boom" });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(summary.sentCount).toBe(0);
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_reminder_id: "claim-1", p_status: "failed" }),
    );
  });

  test("a resume-link failure after a successful claim also finalizes it as failed, never leaving the claim stuck", async () => {
    mockRpc({
      candidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      claim: { reminder_id: "claim-1" },
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({ success: false });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_reminder_id: "claim-1", p_status: "failed", p_recovery_token_id: null }),
    );
  });

  test("one candidate's failure never blocks another candidate's successful reminder", async () => {
    mockRpc({
      candidates: [
        { applicant_id: "aaaaaaaa-0000-0000-0000-000000000000", email: "fails@example.invalid" },
        { applicant_id: "bbbbbbbb-0000-0000-0000-000000000000", email: "succeeds@example.invalid" },
      ],
      claim: { reminder_id: "claim-1" },
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, rawToken: "raw-token", recoveryTokenId: "token-id" });
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    const summary = await runAutomaticReminders();

    expect(summary.candidateCount).toBe(2);
    expect(summary.failedCount).toBe(1);
    expect(summary.sentCount).toBe(1);
  });
});

describe("previewMissingDocumentsForRequest", () => {
  test("a branch mismatch is rejected before the missing-document computation ever runs", async () => {
    branchCheckMaybeSingleMock.mockResolvedValue({ data: { branch: "Hannover" }, error: null });

    const result = await previewMissingDocumentsForRequest(APPLICANT_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(loadApplicantDocumentsDraftMock).not.toHaveBeenCalled();
  });

  test("returns the missing documents when there are any", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });

    const result = await previewMissingDocumentsForRequest(APPLICANT_ID, "Mannheim");

    expect(result).toEqual({
      success: true,
      missingDocuments: [{ requirementId: "req-identity", documentType: "identity_document", label: "Ausweisdokument" }],
    });
  });

  test("fails with a clear message when nothing is currently missing", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "uploaded" })],
      completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
    });

    const result = await previewMissingDocumentsForRequest(APPLICANT_ID, "Mannheim");

    expect(result.success).toBe(false);
  });
});

describe("sendOfficeMissingDocumentsRequest", () => {
  const OFFICE_USER_ID = "22222222-2222-2222-2222-222222222222";
  const RECIPIENT = "applicant@example.invalid";

  // The most important property this branch check adds: a cross-branch
  // request must be rejected *before* any side effect — the email send,
  // the recovery-token mint, and the missing-document computation are
  // all real work that must never happen for another branch's
  // applicant, even though office_record_document_reminder's own RPC-
  // level branch check (tested separately, at the integration level)
  // would eventually reject it too — that RPC call happens last, and
  // its error is logged-and-swallowed on this path (see
  // recordManualReminder's own comment), so relying on it alone would
  // let this function report success after already emailing a
  // cross-branch applicant.
  test("a branch mismatch is rejected before any side effect — no document lookup, no recovery token, no email", async () => {
    branchCheckMaybeSingleMock.mockResolvedValue({ data: { branch: "Hannover" }, error: null });

    const result = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");

    expect(result.success).toBe(false);
    expect(loadApplicantDocumentsDraftMock).not.toHaveBeenCalled();
    expect(createReminderRecoveryTokenMock).not.toHaveBeenCalled();
    expect(sendOfficeMissingDocumentsRequestEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("office_record_document_reminder", expect.anything());
  });

  test("no stored applicant_profiles row (branch query returns null) is also rejected before any side effect", async () => {
    branchCheckMaybeSingleMock.mockResolvedValue({ data: null, error: null });

    const result = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");

    expect(result.success).toBe(false);
    expect(sendOfficeMissingDocumentsRequestEmailMock).not.toHaveBeenCalled();
  });

  test("recomputes the missing-document list fresh at send time rather than trusting a stale preview", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({
      success: true,
      rawToken: "raw-token",
      recoveryTokenId: "token-id",
    });
    sendOfficeMissingDocumentsRequestEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });
    rpcMock.mockResolvedValue({ data: [{ reminder_id: "r1", sent_at: "2026-08-01T00:00:00Z" }], error: null });

    const result = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");

    expect(result.success).toBe(true);
    // loadApplicantDocumentsDraft is called once for this single-applicant
    // send — there is no separate "preview" call folded into this
    // function; the caller (previewMissingDocumentsForRequest) is a
    // fully independent call.
    expect(loadApplicantDocumentsDraftMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith(
      "office_record_document_reminder",
      expect.objectContaining({
        p_applicant_id: APPLICANT_ID,
        p_sent_by: OFFICE_USER_ID,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: RECIPIENT,
      }),
    );
  });

  test("fails with a clear message when nothing is currently missing, and never sends", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "verified" })],
      completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
    });

    const result = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");

    expect(result.success).toBe(false);
    expect(sendOfficeMissingDocumentsRequestEmailMock).not.toHaveBeenCalled();
  });

  test("a failed send is never recorded, and the error is surfaced to the caller", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({
      success: true,
      rawToken: "raw-token",
      recoveryTokenId: "token-id",
    });
    sendOfficeMissingDocumentsRequestEmailMock.mockResolvedValue({ success: false, error: "Sendefehler" });

    const result = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");

    expect(result).toEqual({ success: false, error: "Sendefehler" });
    expect(rpcMock).not.toHaveBeenCalledWith("office_record_document_reminder", expect.anything());
  });

  test("manual sends are allowed even when called repeatedly — no client-side cap", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({
      success: true,
      rawToken: "raw-token",
      recoveryTokenId: "token-id",
    });
    sendOfficeMissingDocumentsRequestEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });
    rpcMock.mockResolvedValue({ data: [{ reminder_id: "r1", sent_at: "2026-08-01T00:00:00Z" }], error: null });

    const first = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");
    const second = await sendOfficeMissingDocumentsRequest(APPLICANT_ID, OFFICE_USER_ID, RECIPIENT, "Mannheim");

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(sendOfficeMissingDocumentsRequestEmailMock).toHaveBeenCalledTimes(2);
  });
});
