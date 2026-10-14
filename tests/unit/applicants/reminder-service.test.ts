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

describe("runAutomaticReminders", () => {
  const INFECTION_REQUIREMENT_ID = "req-infection";

  function infectionRequirement() {
    return requirement({ id: INFECTION_REQUIREMENT_ID, documentType: "infection_protection_instruction" });
  }

  // Category-aware mock: internal_list_automatic_reminder_candidates is
  // now called once per category (dispatched on params.p_category);
  // claim_automatic_document_reminder/finalize_automatic_document_reminder
  // both carry a category too. claimResponses lets a test override the
  // default "successfully claimed" stub per category — `null` simulates
  // the RPC returning zero rows (already claimed/sent by another run —
  // see that RPC's own header comment for why this is a plain empty
  // result, not a thrown error).
  function mockRpc(options: {
    standardCandidates?: { applicant_id: string; email: string }[];
    infectionCandidates?: { applicant_id: string; email: string }[];
    claimResponses?: Partial<Record<"standard" | "infection_protection", { reminder_id: string } | null>>;
    combinedFinalizeError?: { code: string } | null;
  }) {
    const standardCandidates = options.standardCandidates ?? [];
    const infectionCandidates = options.infectionCandidates ?? [];
    const claimResponses = options.claimResponses ?? {};
    const combinedFinalizeError = options.combinedFinalizeError ?? null;

    rpcMock.mockImplementation((name: string, params?: Record<string, unknown>) => {
      if (name === "internal_list_automatic_reminder_candidates") {
        const data = params?.p_category === "infection_protection" ? infectionCandidates : standardCandidates;
        return Promise.resolve({ data, error: null });
      }
      if (name === "claim_automatic_document_reminder") {
        const category = params?.p_category as "standard" | "infection_protection";
        const claimRow = category in claimResponses ? claimResponses[category] : { reminder_id: `claim-${category}` };
        return Promise.resolve({ data: claimRow ? [claimRow] : [], error: null });
      }
      if (name === "finalize_automatic_document_reminder") {
        return Promise.resolve({ data: null, error: null });
      }
      if (name === "finalize_combined_automatic_document_reminders") {
        if (combinedFinalizeError) {
          return Promise.resolve({ data: null, error: combinedFinalizeError });
        }
        return Promise.resolve({
          data: [{ standard_reminder_id: params?.p_standard_reminder_id, infection_reminder_id: params?.p_infection_reminder_id }],
          error: null,
        });
      }
      throw new Error(`unexpected RPC: ${name}`);
    });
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
  });

  test("a candidate with nothing missing is skipped — no claim attempted, nothing sent", async () => {
    mockRpc({ standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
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

  test("a standard-only candidate is claimed before anything is sent, then finalized as sent with a category-scoped idempotency key", async () => {
    mockRpc({ standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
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
        p_category: "standard",
        p_recipient_email: "a@example.invalid",
        p_missing_document_types: ["residence_permit"],
      }),
    );
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientEmail: "a@example.invalid",
        missingDocumentLabels: ["Aufenthaltstitel"],
        idempotencyKey: `automatic-document-reminder:standard:${APPLICANT_ID}`,
      }),
    );
    expect(rpcMock).toHaveBeenCalledWith(
      "finalize_automatic_document_reminder",
      expect.objectContaining({
        p_reminder_id: "claim-standard",
        p_expected_category: "standard",
        p_status: "sent",
        p_recovery_token_id: "token-id",
      }),
    );
    // The old, now-removed automatic path through office_record_document_reminder
    // must never be called for the automatic reminder type.
    expect(rpcMock).not.toHaveBeenCalledWith("office_record_document_reminder", expect.anything());
  });

  test("an infection_protection-only candidate is claimed and sent under its own category, never the standard one", async () => {
    mockRpc({ infectionCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [infectionRequirement()],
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
      expect.objectContaining({ p_category: "infection_protection", p_missing_document_types: ["infection_protection_instruction"] }),
    );
    expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        missingDocumentLabels: ["Infektionsschutzbelehrung"],
        idempotencyKey: `automatic-document-reminder:infection_protection:${APPLICANT_ID}`,
      }),
    );
    expect(rpcMock).not.toHaveBeenCalledWith(
      "claim_automatic_document_reminder",
      expect.objectContaining({ p_category: "standard" }),
    );
  });

  test("a 48h-eligible-only applicant missing both documents is sent a standard reminder that NEVER mentions Infektionsschutzbelehrung", async () => {
    // Eligible for "standard" only (not yet 7 days old, so absent from
    // the infection_protection candidate list) — even though the health
    // document happens to also be missing, its own deadline has not
    // arrived, and it must never be claimed or mentioned here.
    mockRpc({ standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
    loadApplicantDocumentsDraftMock.mockResolvedValue({
      requirements: [requirement(), infectionRequirement()],
      documents: [],
      completion: { requiredCount: 2, completedRequiredCount: 0, isComplete: false },
    });
    createReminderRecoveryTokenMock.mockResolvedValue({
      success: true,
      rawToken: "raw-token",
      recoveryTokenId: "token-id",
    });
    sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

    await runAutomaticReminders();

    expect(sendDocumentReminderEmailMock).toHaveBeenCalledTimes(1);
    const call = sendDocumentReminderEmailMock.mock.calls[0][0];
    expect(call.missingDocumentLabels).toEqual(["Aufenthaltstitel"]);
    expect(call.missingDocumentLabels).not.toContain("Infektionsschutzbelehrung");
    expect(rpcMock).not.toHaveBeenCalledWith(
      "claim_automatic_document_reminder",
      expect.objectContaining({ p_category: "infection_protection" }),
    );
  });

  test("a candidate already claimed or sent by another run is skipped, not treated as a failure", async () => {
    mockRpc({
      standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      claimResponses: { standard: null },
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
    mockRpc({ standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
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
      expect.objectContaining({ p_reminder_id: "claim-standard", p_expected_category: "standard", p_status: "failed" }),
    );
  });

  test("a resume-link failure after a successful claim also finalizes it as failed, never leaving the claim stuck", async () => {
    mockRpc({ standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }] });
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
      expect.objectContaining({
        p_reminder_id: "claim-standard",
        p_expected_category: "standard",
        p_status: "failed",
        p_recovery_token_id: null,
      }),
    );
  });

  test("one candidate's failure never blocks another candidate's successful reminder", async () => {
    mockRpc({
      standardCandidates: [
        { applicant_id: "aaaaaaaa-0000-0000-0000-000000000000", email: "fails@example.invalid" },
        { applicant_id: "bbbbbbbb-0000-0000-0000-000000000000", email: "succeeds@example.invalid" },
      ],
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

  // -------------------------------------------------------------
  // Same-run >=7-day combined case (T-REMINDER)
  // -------------------------------------------------------------
  describe("combined send (both categories eligible and missing in the same run)", () => {
    function mockBothEligible() {
      mockRpc({
        standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        infectionCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
      });
      loadApplicantDocumentsDraftMock.mockResolvedValue({
        requirements: [requirement(), infectionRequirement()],
        documents: [],
        completion: { requiredCount: 2, completedRequiredCount: 0, isComplete: false },
      });
    }

    test("H: claims both categories, mints exactly one token, sends exactly one email with the union of labels, invokes the atomic combined-finalize RPC exactly once (never two single finalizations)", async () => {
      mockBothEligible();
      createReminderRecoveryTokenMock.mockResolvedValue({
        success: true,
        rawToken: "raw-token",
        recoveryTokenId: "token-id",
      });
      sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

      const summary = await runAutomaticReminders();

      expect(summary.sentCount).toBe(1);
      expect(createReminderRecoveryTokenMock).toHaveBeenCalledTimes(1);
      expect(sendDocumentReminderEmailMock).toHaveBeenCalledTimes(1);
      expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          missingDocumentLabels: ["Aufenthaltstitel", "Infektionsschutzbelehrung"],
          idempotencyKey: `automatic-document-reminder:combined:${APPLICANT_ID}`,
        }),
      );
      const combinedCalls = rpcMock.mock.calls.filter(
        (call: unknown[]) => call[0] === "finalize_combined_automatic_document_reminders",
      );
      expect(combinedCalls).toHaveLength(1);
      expect(combinedCalls[0][1]).toEqual(
        expect.objectContaining({
          p_standard_reminder_id: "claim-standard",
          p_infection_reminder_id: "claim-infection_protection",
          p_status: "sent",
          p_recovery_token_id: "token-id",
        }),
      );
      // The single-row finalize RPC must never be called for the
      // both-claims-obtained combined path.
      expect(rpcMock).not.toHaveBeenCalledWith("finalize_automatic_document_reminder", expect.anything());
    });

    test("partial claim (only standard obtained) degrades to a standard-only send — never a combined one", async () => {
      mockRpc({
        standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        infectionCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        claimResponses: { infection_protection: null },
      });
      loadApplicantDocumentsDraftMock.mockResolvedValue({
        requirements: [requirement(), infectionRequirement()],
        documents: [],
        completion: { requiredCount: 2, completedRequiredCount: 0, isComplete: false },
      });
      createReminderRecoveryTokenMock.mockResolvedValue({
        success: true,
        rawToken: "raw-token",
        recoveryTokenId: "token-id",
      });
      sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

      const summary = await runAutomaticReminders();

      expect(summary.sentCount).toBe(1);
      expect(createReminderRecoveryTokenMock).toHaveBeenCalledTimes(1);
      expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          missingDocumentLabels: ["Aufenthaltstitel"],
          idempotencyKey: `automatic-document-reminder:standard:${APPLICANT_ID}`,
        }),
      );
      expect(rpcMock).toHaveBeenCalledWith(
        "finalize_automatic_document_reminder",
        expect.objectContaining({ p_expected_category: "standard", p_status: "sent" }),
      );
      // The category that was never claimed here must never be finalized.
      expect(rpcMock).not.toHaveBeenCalledWith(
        "finalize_automatic_document_reminder",
        expect.objectContaining({ p_expected_category: "infection_protection" }),
      );
    });

    test("partial claim (only infection_protection obtained) degrades to an infection-only send", async () => {
      mockRpc({
        standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        infectionCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        claimResponses: { standard: null },
      });
      loadApplicantDocumentsDraftMock.mockResolvedValue({
        requirements: [requirement(), infectionRequirement()],
        documents: [],
        completion: { requiredCount: 2, completedRequiredCount: 0, isComplete: false },
      });
      createReminderRecoveryTokenMock.mockResolvedValue({
        success: true,
        rawToken: "raw-token",
        recoveryTokenId: "token-id",
      });
      sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });

      const summary = await runAutomaticReminders();

      expect(summary.sentCount).toBe(1);
      expect(sendDocumentReminderEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          missingDocumentLabels: ["Infektionsschutzbelehrung"],
          idempotencyKey: `automatic-document-reminder:infection_protection:${APPLICANT_ID}`,
        }),
      );
      expect(rpcMock).not.toHaveBeenCalledWith(
        "finalize_automatic_document_reminder",
        expect.objectContaining({ p_expected_category: "standard" }),
      );
    });

    test("neither claim obtained: skipped, never sent, never finalized", async () => {
      mockRpc({
        standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        infectionCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        claimResponses: { standard: null, infection_protection: null },
      });
      loadApplicantDocumentsDraftMock.mockResolvedValue({
        requirements: [requirement(), infectionRequirement()],
        documents: [],
        completion: { requiredCount: 2, completedRequiredCount: 0, isComplete: false },
      });

      const summary = await runAutomaticReminders();

      expect(summary.skippedAlreadyClaimedCount).toBe(1);
      expect(summary.sentCount).toBe(0);
      expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
      expect(rpcMock).not.toHaveBeenCalledWith("finalize_automatic_document_reminder", expect.anything());
    });

    test("I: token-mint failure after both claims succeed uses one atomic combined finalization to failed", async () => {
      mockBothEligible();
      createReminderRecoveryTokenMock.mockResolvedValue({ success: false });

      const summary = await runAutomaticReminders();

      expect(summary.failedCount).toBe(1);
      expect(sendDocumentReminderEmailMock).not.toHaveBeenCalled();
      const combinedCalls = rpcMock.mock.calls.filter(
        (call: unknown[]) => call[0] === "finalize_combined_automatic_document_reminders",
      );
      expect(combinedCalls).toHaveLength(1);
      expect(combinedCalls[0][1]).toEqual(
        expect.objectContaining({
          p_standard_reminder_id: "claim-standard",
          p_infection_reminder_id: "claim-infection_protection",
          p_status: "failed",
          p_recovery_token_id: null,
        }),
      );
      expect(rpcMock).not.toHaveBeenCalledWith("finalize_automatic_document_reminder", expect.anything());
    });

    test("J: provider-send failure after both claims succeed uses one atomic combined finalization to failed, with the already-minted token id recorded", async () => {
      mockBothEligible();
      createReminderRecoveryTokenMock.mockResolvedValue({
        success: true,
        rawToken: "raw-token",
        recoveryTokenId: "token-id",
      });
      sendDocumentReminderEmailMock.mockResolvedValue({ success: false, error: "boom" });

      const summary = await runAutomaticReminders();

      expect(summary.failedCount).toBe(1);
      expect(summary.sentCount).toBe(0);
      const combinedCalls = rpcMock.mock.calls.filter(
        (call: unknown[]) => call[0] === "finalize_combined_automatic_document_reminders",
      );
      expect(combinedCalls).toHaveLength(1);
      expect(combinedCalls[0][1]).toEqual(
        expect.objectContaining({
          p_standard_reminder_id: "claim-standard",
          p_infection_reminder_id: "claim-infection_protection",
          p_status: "failed",
          p_recovery_token_id: "token-id",
        }),
      );
      expect(rpcMock).not.toHaveBeenCalledWith("finalize_automatic_document_reminder", expect.anything());
    });

    test("K: combined-finalize RPC failure after a successful provider send does not count as sent, and never falls back to a second finalize/token/send", async () => {
      mockBothEligible();
      createReminderRecoveryTokenMock.mockResolvedValue({
        success: true,
        rawToken: "raw-token",
        recoveryTokenId: "token-id",
      });
      sendDocumentReminderEmailMock.mockResolvedValue({ success: true, messageId: "msg-1" });
      // Override just for this test: the atomic finalize RPC itself
      // reports a database-level failure even though the email already
      // sent successfully — the exact ambiguity this design accepts
      // (see processCombinedReminder's own doc comment) without ever
      // silently reporting it as a successful send.
      mockRpc({
        standardCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        infectionCandidates: [{ applicant_id: APPLICANT_ID, email: "a@example.invalid" }],
        combinedFinalizeError: { code: "UNKNOWN" },
      });

      const summary = await runAutomaticReminders();

      // Not counted as sent, even though the email really did go out —
      // durable recording is part of what "sent" means in this summary.
      expect(summary.sentCount).toBe(0);
      expect(summary.failedCount).toBe(1);
      // Exactly one email attempt, one token mint, one combined-finalize
      // attempt — no retry loop, no fallback to the single-row finalize
      // RPC, no second token, no second send.
      expect(sendDocumentReminderEmailMock).toHaveBeenCalledTimes(1);
      expect(createReminderRecoveryTokenMock).toHaveBeenCalledTimes(1);
      const combinedCalls = rpcMock.mock.calls.filter(
        (call: unknown[]) => call[0] === "finalize_combined_automatic_document_reminders",
      );
      expect(combinedCalls).toHaveLength(1);
      expect(rpcMock).not.toHaveBeenCalledWith("finalize_automatic_document_reminder", expect.anything());
    });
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
