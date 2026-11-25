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

const listNotRequiredMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/office/document-not-required-service", () => ({
  listNotRequiredRequirementIds: listNotRequiredMock,
}));

const listManuallyClosedMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/office/document-completion-service", () => ({
  listManuallyClosedRequirementIds: listManuallyClosedMock,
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
const sendInfectionProtectionReminderEmailMock = vi.hoisted(() => vi.fn());
const sendOfficeMissingDocumentsRequestEmailMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/send-document-reminder-emails", () => ({
  sendDocumentReminderEmail: sendDocumentReminderEmailMock,
  sendInfectionProtectionReminderEmail: sendInfectionProtectionReminderEmailMock,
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
    id: overrides.id ?? "req-residence",
    documentType: overrides.documentType ?? "residence_permit",
    isRequired: overrides.isRequired ?? (overrides.documentType === "infection_protection_instruction"),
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
    requirementId: overrides.requirementId ?? "req-residence",
    documentType: "residence_permit",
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
  listNotRequiredMock.mockReset();
  listNotRequiredMock.mockResolvedValue(new Set<string>());
  listManuallyClosedMock.mockReset();
  listManuallyClosedMock.mockResolvedValue(new Set<string>());
  loadApplicantDocumentsDraftMock.mockReset();
  createReminderRecoveryTokenMock.mockReset();
  sendDocumentReminderEmailMock.mockReset();
  sendInfectionProtectionReminderEmailMock.mockReset();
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
      { requirementId: "req-residence", documentType: "residence_permit", label: "Aufenthaltstitel" },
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
    expect(result![0].documentType).toBe("residence_permit");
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

describe("runAutomaticReminders (schedule v2: Reminder 1 = all missing documents, Reminder 2 = Infektionsschutz only)", () => {
  const INFECTION_REQUIREMENT_ID = "req-infection";
  const OTHER_APPLICANT_ID = "22222222-2222-2222-2222-222222222222";

  function infectionRequirement() {
    return requirement({ id: INFECTION_REQUIREMENT_ID, documentType: "infection_protection_instruction" });
  }

  function missingDraft(requirements: ReturnType<typeof requirement>[], documents: ReturnType<typeof document>[] = []) {
    return {
      requirements,
      documents,
      completion: { requiredCount: requirements.length, completedRequiredCount: 0, isComplete: false },
    };
  }

  // The database decides who is due (submitted_at + 1 day for "standard", successful
  // Reminder 1 + 5 days for "infection_protection"); the service is driven by those lists.
  function mockRpc(options: {
    firstCandidates?: { applicant_id: string; email: string }[];
    finalCandidates?: { applicant_id: string; email: string }[];
    claimResponses?: Partial<Record<"standard" | "infection_protection", { reminder_id: string } | null>>;
    finalizeError?: { code: string } | null;
  }) {
    const first = options.firstCandidates ?? [];
    const final = options.finalCandidates ?? [];
    const claimResponses = options.claimResponses ?? {};

    rpcMock.mockImplementation((name: string, params?: Record<string, unknown>) => {
      if (name === "internal_list_automatic_reminder_candidates") {
        return Promise.resolve({ data: params?.p_category === "infection_protection" ? final : first, error: null });
      }
      if (name === "claim_automatic_document_reminder") {
        const category = params?.p_category as "standard" | "infection_protection";
        const claimRow = category in claimResponses ? claimResponses[category] : { reminder_id: `claim-${category}` };
        return Promise.resolve({ data: claimRow ? [claimRow] : [], error: null });
      }
      if (name === "finalize_automatic_document_reminder") {
        const isSent = params?.p_status === "sent";
        return Promise.resolve({ data: null, error: isSent ? (options.finalizeError ?? null) : null });
      }
      throw new Error(`unexpected RPC: ${name}`);
    });
  }

  function tokenOk() {
    createReminderRecoveryTokenMock.mockResolvedValue({ success: true, rawToken: "raw-token", recoveryTokenId: "token-id" });
  }

  test("an empty candidate list sends nothing", async () => {
    mockRpc({});

    const summary = await runAutomaticReminders();

    expect(summary).toEqual({
      candidateCount: 0,
      sentCount: 0,
      skippedNoMissingDocumentsCount: 0,
      skippedAlreadyClaimedCount: 0,
      failedCount: 0,
    });
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
    expect(sendInfectionProtectionReminderEmailMock).not.toHaveBeenCalled();
  });

  test("Reminder 1 lists ALL missing documents (including Infektionsschutz) in ONE email, claimed before sending, finalized as sent", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement(), infectionRequirement()]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    const summary = await runAutomaticReminders();

    expect(summary.sentCount).toBe(1);
    expect(rpcMock).toHaveBeenCalledWith(
      "claim_automatic_document_reminder",
      expect.objectContaining({
        p_applicant_id: APPLICANT_ID,
        p_category: "standard",
        p_recipient_email: "a@example.invalid",
        p_missing_document_types: ["residence_permit", "infection_protection_instruction"],
      }),
    );
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledTimes(1);
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientEmail: "a@example.invalid",
        missingDocumentLabels: ["Aufenthaltstitel", "Infektionsschutzbelehrung"],
        idempotencyKey: `automatic-document-reminder:v2:standard:${APPLICANT_ID}`,
      }),
    );
    expect(sendInfectionProtectionReminderEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_reminder_id: "claim-standard", p_expected_category: "standard", p_status: "sent", p_recovery_token_id: "token-id" }),
    );
    // The claim happens before the send.
    const claimOrder = rpcMock.mock.invocationCallOrder[rpcMock.mock.calls.findIndex((c) => c[0] === "claim_automatic_document_reminder")];
    expect(claimOrder).toBeLessThan(sendDocumentReminderEmailMock.mock.invocationCallOrder[0]);
    expect(rpcMock).not.toHaveBeenCalledWith("office_record_document_reminder", expect.anything());
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_combined_automatic_document_reminders", expect.anything());
  });

  test("a send that threw (ambiguous) leaves the claim in place, is not finalized sent or failed, and does not abort the batch", async () => {
    mockRpc({
      firstCandidates: [
        { applicant_id: APPLICANT_ID, email: "a@example.invalid" },
        { applicant_id: "applicant-2", email: "b@example.invalid" },
      ],
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));
    tokenOk();
    sendDocumentReminderEmailMock
      .mockResolvedValueOnce({ success: false, error: "x", ambiguous: true })
      .mockResolvedValueOnce({ success: true, messageId: "msg-2" });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(summary.sentCount).toBe(1);
    const finalizes = rpcMock.mock.calls.filter((c) => c[0] === "finalize_automatic_document_reminder");
    expect(finalizes).toHaveLength(1);
    expect(finalizes[0][1]).toMatchObject({ p_reminder_id: "claim-standard", p_status: "sent" });
  });

  test("a definite provider rejection is still finalized failed", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: false, error: "x" });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_status: "failed" }),
    );
  });

  test("Reminder 1 is sent for documents Office never requested (automatically identified as missing)", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    expect((await runAutomaticReminders()).sentCount).toBe(1);
    // No Office request involved anywhere: only the automatic claim/finalize RPCs are used.
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual([
      "internal_list_automatic_reminder_candidates",
      "internal_list_automatic_reminder_candidates",
      "claim_automatic_document_reminder",
      "finalize_automatic_document_reminder",
    ]);
  });

  test("Reminder 1 with nothing missing is skipped: no claim, no email", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "uploaded" })],
      completion: { requiredCount: 1, completedRequiredCount: 1, isComplete: true },
    });

    const summary = await runAutomaticReminders();

    expect(summary.skippedNoMissingDocumentsCount).toBe(1);
    expect(summary.sentCount).toBe(0);
    expect(rpcMock).not.toHaveBeenCalledWith("claim_automatic_document_reminder", expect.anything());
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
  });

  test("the list reflects what is missing NOW: a document that arrived or was closed since the last run is dropped", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement(), infectionRequirement()]));
    listManuallyClosedMock.mockResolvedValue(new Set([INFECTION_REQUIREMENT_ID]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    await runAutomaticReminders();

    expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(expect.objectContaining({ missingDocumentLabels: ["Aufenthaltstitel"] }));
  });

  test("Reminder 2 mentions the Infektionsschutz document ONLY, via its own email, claimed under its own category", async () => {
    mockRpc({ finalCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement(), infectionRequirement()]));
    tokenOk();
    sendInfectionProtectionReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-2" });

    const summary = await runAutomaticReminders();

    expect(summary.sentCount).toBe(1);
    expect(rpcMock).toHaveBeenCalledWith(
      "claim_automatic_document_reminder",
      expect.objectContaining({ p_category: "infection_protection", p_missing_document_types: ["infection_protection_instruction"] }),
    );
    expect(sendInfectionProtectionReminderEmailMock).toHaveBeenCalledTimes(1);
    expect(sendInfectionProtectionReminderEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        missingDocumentLabels: ["Infektionsschutzbelehrung"],
        idempotencyKey: `automatic-document-reminder:v2:infection_protection:${APPLICANT_ID}`,
      }),
    );
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_reminder_id: "claim-infection_protection", p_expected_category: "infection_protection", p_status: "sent" }),
    );
  });

  test("Reminder 2 is NOT sent when the Infektionsschutz document is complete — the sequence ends without an email", async () => {
    mockRpc({ finalCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      // other document still missing, but only the Infektionsschutz document matters for Reminder 2
      requirements: [requirement(), infectionRequirement()],
      documents: [document({ requirementId: INFECTION_REQUIREMENT_ID, status: "verified" })],
      completion: { requiredCount: 2, completedRequiredCount: 1, isComplete: false },
    });

    const summary = await runAutomaticReminders();

    expect(summary.skippedNoMissingDocumentsCount).toBe(1);
    expect(summary.sentCount).toBe(0);
    expect(rpcMock).not.toHaveBeenCalledWith("claim_automatic_document_reminder", expect.anything());
    expect(sendInfectionProtectionReminderEmailMock).not.toHaveBeenCalled();
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
  });

  test.each([
    ["Erledigt", () => listManuallyClosedMock.mockResolvedValue(new Set([INFECTION_REQUIREMENT_ID]))],
    ["Nicht erforderlich", () => listNotRequiredMock.mockResolvedValue(new Set([INFECTION_REQUIREMENT_ID]))],
  ])("Reminder 2 is NOT sent when the Infektionsschutz document was marked %s", async (_label, mark) => {
    mockRpc({ finalCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([infectionRequirement()]));
    mark();

    const summary = await runAutomaticReminders();

    expect(summary.skippedNoMissingDocumentsCount).toBe(1);
    expect(sendInfectionProtectionReminderEmailMock).not.toHaveBeenCalled();
  });

  test("a step already claimed or sent by another run is skipped, not treated as a failure (idempotency)", async () => {
    mockRpc({
      firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      claimResponses: { standard: null },
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));

    const summary = await runAutomaticReminders();

    expect(summary.skippedAlreadyClaimedCount).toBe(1);
    expect(summary.failedCount).toBe(0);
    expect(createReminderRecoveryTokenMock).not.toHaveBeenCalled();
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
  });

  test("a failed send finalizes the claim as failed — this is what frees the step for a retry on a later run", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: false, error: "boom" });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(summary.sentCount).toBe(0);
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_reminder_id: "claim-standard", p_status: "failed" }),
    );
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_automatic_document_reminder", expect.objectContaining({ p_status: "sent" }));
  });

  test("a failed Reminder 2 send is retried with the same stable idempotency key (never a second logical reminder)", async () => {
    mockRpc({ finalCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([infectionRequirement()]));
    tokenOk();
    sendInfectionProtectionReminderEmailMock.mockResolvedValueOnce({ success: false, error: "boom" });
    sendInfectionProtectionReminderEmailMock.mockResolvedValueOnce({ success: true, messageId: "msg" });

    expect((await runAutomaticReminders()).failedCount).toBe(1);
    expect((await runAutomaticReminders()).sentCount).toBe(1);

    const keys = sendInfectionProtectionReminderEmailMock.mock.calls.map((c) => c[0].idempotencyKey);
    expect(keys).toEqual([
      `automatic-document-reminder:v2:infection_protection:${APPLICANT_ID}`,
      `automatic-document-reminder:v2:infection_protection:${APPLICANT_ID}`,
    ]);
  });

  test("a resume-link failure after a successful claim also finalizes it as failed, never leaving the claim stuck", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));
    createReminderRecoveryTokenMock.mockResolvedValue({ success: false, error: "no token" });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({ p_status: "failed", p_recovery_token_id: null }),
    );
  });

  test("a send that succeeded but could not be recorded counts as failed, never as sent", async () => {
    mockRpc({ firstCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }], finalizeError: { code: "XX000" } });
    loadApplicantDocumentsDraftMock.mockResolvedValue(missingDraft([requirement()]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    const summary = await runAutomaticReminders();

    expect(summary.sentCount).toBe(0);
    expect(summary.failedCount).toBe(1);
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledTimes(1);
  });

  test("one candidate's failure never blocks another candidate's successful reminder", async () => {
    mockRpc({
      firstCandidates: [
        { applicant_id: APPLICANT_ID, email: "a@example.invalid" },
        { applicant_id: OTHER_APPLICANT_ID, email: "b@example.invalid" },
      ],
    });
    loadApplicantDocumentsDraftMock.mockResolvedValueOnce(null).mockResolvedValueOnce(missingDraft([requirement()]));
    tokenOk();
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    const summary = await runAutomaticReminders();

    expect(summary.failedCount).toBe(1);
    expect(summary.sentCount).toBe(1);
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(expect.objectContaining({ recipientEmail: "b@example.invalid" }));
  });

  test("there is no third step: only the two categories are ever listed", async () => {
    mockRpc({});

    await runAutomaticReminders();

    const listed = rpcMock.mock.calls
      .filter((c) => c[0] === "internal_list_automatic_reminder_candidates")
      .map((c) => (c[1] as { p_category: string }).p_category)
      .sort();
    expect(listed).toEqual(["infection_protection", "standard"]);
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
      missingDocuments: [{ requirementId: "req-residence", documentType: "residence_permit", label: "Aufenthaltstitel" }],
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

describe("Nicht erforderlich (per-document reminder suppression)", () => {
  const twoMissing = {
    requirements: [
      requirement({ id: "req-residence", documentType: "residence_permit" }),
      requirement({ id: "req-school", documentType: "school_certificate", isRequired: false, maxFiles: 1 }),
    ],
    documents: [],
    completion: { requiredCount: 0, completedRequiredCount: 0, isComplete: false },
  };

  test("only the marked requirement drops out; other missing documents are still reminded", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue(twoMissing);
    listNotRequiredMock.mockResolvedValue(new Set(["req-residence"]));

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result!.map((d) => d.requirementId)).toEqual(["req-school"]);
  });

  test("Erledigt: only the manually completed requirement drops out of the reminder list; the others stay", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue(twoMissing);
    listManuallyClosedMock.mockResolvedValue(new Set(["req-residence"]));

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result!.map((d) => d.requirementId)).toEqual(["req-school"]);
  });

  test("Erledigt applies to a rejected document too, and all closed means nothing to remind", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "rejected" })],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    listManuallyClosedMock.mockResolvedValue(new Set(["req-residence"]));

    expect(await computeMissingOrRejectedDocuments(APPLICANT_ID)).toEqual([]);
  });

  test("an unreadable Erledigt list fails closed (null, so no reminder is sent)", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue(twoMissing);
    listManuallyClosedMock.mockResolvedValue(null);

    expect(await computeMissingOrRejectedDocuments(APPLICANT_ID)).toBeNull();
  });

  test("with nothing marked, behavior is unchanged", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue(twoMissing);

    const result = await computeMissingOrRejectedDocuments(APPLICANT_ID);

    expect(result!.map((d) => d.requirementId)).toEqual(["req-residence", "req-school"]);
  });

  test("marks apply to a rejected document too (nothing is reminded for it)", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [document({ status: "rejected" })],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    listNotRequiredMock.mockResolvedValue(new Set(["req-residence"]));

    expect(await computeMissingOrRejectedDocuments(APPLICANT_ID)).toEqual([]);
  });

  test("an unreadable mark list fails closed (null, so no reminder is sent)", async () => {
    loadApplicantDocumentsDraftMock.mockResolvedValue(twoMissing);
    listNotRequiredMock.mockResolvedValue(null);

    expect(await computeMissingOrRejectedDocuments(APPLICANT_ID)).toBeNull();
  });

  test("the automatic job sends nothing when every missing document is marked", async () => {
    rpcMock.mockImplementation((name: string, params?: Record<string, unknown>) => {
      if (name === "internal_list_automatic_reminder_candidates") {
        return Promise.resolve({
          data: params?.p_category === "standard" ? [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] : [],
          error: null,
        });
      }
      throw new Error(`unexpected RPC: ${name}`);
    });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement()],
      documents: [],
      completion: { requiredCount: 1, completedRequiredCount: 0, isComplete: false },
    });
    listNotRequiredMock.mockResolvedValue(new Set(["req-residence"]));

    const summary = await runAutomaticReminders();

    expect(summary.skippedNoMissingDocumentsCount).toBe(1);
    expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
  });
});
