import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { mockExportApplicantToZvoove, mockExportDocumentsForApplicant } = vi.hoisted(() => ({
  mockExportApplicantToZvoove: vi.fn(),
  mockExportDocumentsForApplicant: vi.fn(),
}));

vi.mock("@/lib/zvoove/outbound/export-service", () => ({
  exportApplicantToZvoove: mockExportApplicantToZvoove,
}));

vi.mock("@/lib/zvoove/outbound/document-only-export-service", () => ({
  exportDocumentsForApplicant: mockExportDocumentsForApplicant,
}));

import {
  requestZvooveExport,
  requestZvooveDocumentExport,
  mapExportOutcome,
  mapDocumentsOnlyOutcome,
} from "@/lib/office/zvoove-export-service";
import type { DocumentsOnlyExportOutcome } from "@/lib/zvoove/outbound/document-only-export-service";
import type { ExportOutcome, ExportErrorCode } from "@/lib/zvoove/outbound/errors";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const BRANCH = "Mannheim" as const;

const DATA_INVALID_CODES: ExportErrorCode[] = [
  "personalnummer_mismatch",
  "personalnummer_mismatch_after_fallback",
  "unsupported_resource_type",
  "invalid_country_mapping",
  "invalid_iban",
  "zvoove_mapping_failed",
  "zvoove_validation_failed",
];

const UNEXPECTED_ERROR_CODES: ExportErrorCode[] = [
  "zvoove_link_reconciliation_failed",
  "unexpected_error",
];

beforeEach(() => {
  mockExportApplicantToZvoove.mockReset();
  mockExportDocumentsForApplicant.mockReset();
});

describe("requestZvooveExport — input validation", () => {
  test("a malformed applicantId is rejected before T9.2 is ever called", async () => {
    const result = await requestZvooveExport("not-a-uuid", OFFICE_USER_ID, BRANCH);

    expect(result).toEqual({ success: false, code: "invalid_request", nextAction: "none" });
    expect(mockExportApplicantToZvoove).not.toHaveBeenCalled();
  });

  test("a valid request calls T9.2 with exactly (applicantId, officeBranch, officeUserId) — note the reordering", async () => {
    mockExportApplicantToZvoove.mockResolvedValue({ status: "already_current" });

    await requestZvooveExport(APPLICANT_ID, OFFICE_USER_ID, BRANCH);

    expect(mockExportApplicantToZvoove).toHaveBeenCalledTimes(1);
    expect(mockExportApplicantToZvoove).toHaveBeenCalledWith(APPLICANT_ID, BRANCH, OFFICE_USER_ID);
  });
});

describe("mapExportOutcome — primary business outcomes", () => {
  test("success -> exported / none", () => {
    const outcome: ExportOutcome = { status: "success", attemptedFields: ["email"] };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: true, code: "exported", nextAction: "none" });
  });

  test("success + finalizeFailed -> exported / none + finalization_uncertain warning", () => {
    const outcome: ExportOutcome = { status: "success", attemptedFields: ["email"], finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: true,
      code: "exported",
      nextAction: "none",
      warning: "finalization_uncertain",
    });
  });

  test("already_current -> already_current / none", () => {
    const outcome: ExportOutcome = { status: "already_current" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: true, code: "already_current", nextAction: "none" });
  });

  test("already_current + finalizeFailed -> already_current / none + warning", () => {
    const outcome: ExportOutcome = { status: "already_current", finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: true,
      code: "already_current",
      nextAction: "none",
      warning: "finalization_uncertain",
    });
  });

  test("concurrent_export -> concurrent_export / retry_later, never a warning field", () => {
    const outcome: ExportOutcome = { status: "concurrent_export" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "concurrent_export", nextAction: "retry_later" });
  });

  test("claim_denied / export_not_available -> export_unavailable / manual_review", () => {
    const outcome: ExportOutcome = { status: "claim_denied", errorCode: "export_not_available" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "export_unavailable", nextAction: "manual_review" });
  });

  test("claim_denied / applicant_not_exportable -> not_export_ready / correct_data", () => {
    const outcome: ExportOutcome = { status: "claim_denied", errorCode: "applicant_not_exportable" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "not_export_ready", nextAction: "correct_data" });
  });

  test("identity reconciliation required -> identity_reconciliation_required / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_identity_reconciliation_required" };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: false,
      code: "identity_reconciliation_required",
      nextAction: "manual_review",
    });
  });

  test.each(DATA_INVALID_CODES)("failed / %s -> data_invalid / correct_data", (errorCode) => {
    const outcome: ExportOutcome = { status: "failed", errorCode };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "data_invalid", nextAction: "correct_data" });
  });

  test("zvoove_write_failed -> write_uncertain / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_write_failed" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "write_uncertain", nextAction: "manual_review" });
  });

  test("zvoove_verification_failed -> write_unconfirmed / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_verification_failed" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "write_unconfirmed", nextAction: "manual_review" });
  });

  test("verification_failed status -> verification_failed / manual_review", () => {
    const outcome: ExportOutcome = { status: "verification_failed", attemptedFields: ["iban"] };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "verification_failed", nextAction: "manual_review" });
  });

  test("partial_success (profile transferred, a document did not settle) -> a SUCCESS with its own code, so the UI can state both facts separately", () => {
    const outcome: ExportOutcome = {
      status: "partial_success",
      attemptedFields: [],
      documentIssues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }],
      documentStates: [{ documentId: "doc-1", state: "reconciliation_required" }],
    };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: true,
      code: "exported_documents_need_attention",
      nextAction: "manual_review",
      documentStates: [{ documentId: "doc-1", state: "reconciliation_required" }],
    });
  });

  test("partial_success + finalizeFailed keeps the code, only adds the warning", () => {
    const outcome: ExportOutcome = {
      status: "partial_success",
      attemptedFields: [],
      documentIssues: [{ documentType: "infection_protection_instruction", outcome: "failed" }],
      finalizeFailed: true,
    };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: true,
      code: "exported_documents_need_attention",
      warning: "finalization_uncertain",
    });
  });

  test("success and already_current carry the per-document states of the run", () => {
    const documentStates = [{ documentId: "doc-1", state: "exported" as const }];
    expect(mapExportOutcome({ status: "success", attemptedFields: [], documentStates })).toMatchObject({ code: "exported", documentStates });
    expect(mapExportOutcome({ status: "already_current", documentStates })).toMatchObject({ code: "already_current", documentStates });
  });

  test.each(UNEXPECTED_ERROR_CODES)("failed / %s -> unexpected_error / manual_review", (errorCode) => {
    const outcome: ExportOutcome = { status: "failed", errorCode };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "unexpected_error", nextAction: "manual_review" });
  });
});

describe("mapExportOutcome — zvoove_read_failed / zvoove_link_reconciliation_failed are never treated as a data problem", () => {
  test("zvoove_read_failed is genuinely operational (network/timeout/auth/server), never a PP data issue — Office must not be told to correct data", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_read_failed" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "identity_unverified", nextAction: "retry_later", failedStage: "identity" });
  });

  test("an incompatible zvoove response is reported as such, at the identity stage", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_response_incompatible" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "response_incompatible", nextAction: "manual_review", failedStage: "identity" });
  });

  test("documents-only: read failures and incompatible responses get their own codes", () => {
    expect(mapDocumentsOnlyOutcome({ status: "failed", errorCode: "zvoove_read_failed" })).toMatchObject({ code: "identity_unverified", failedStage: "identity" });
    expect(mapDocumentsOnlyOutcome({ status: "failed", errorCode: "zvoove_response_incompatible" })).toMatchObject({ code: "response_incompatible", failedStage: "identity" });
  });

  test("documents-only: incomplete carries safe per-document reasons and stages, nothing else", () => {
    const result = mapDocumentsOnlyOutcome({
      status: "incomplete",
      newlyExportedCount: 0,
      documentIssues: [{ documentType: "residence_permit", outcome: "failed", reason: "upload_rejected", failureStage: "file_upload" }],
      documentStates: [],
    });
    expect(result).toMatchObject({
      code: "documents_need_attention",
      failedStage: "documents",
      issues: [{ documentType: "residence_permit", outcome: "failed", reason: "upload_rejected", stage: "file_upload" }],
    });
  });

  test("zvoove_link_reconciliation_failed has no applicant-editable field to correct — Office must not be told to correct data", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_link_reconciliation_failed" };
    expect(mapExportOutcome(outcome)).toMatchObject({ success: false, code: "unexpected_error", nextAction: "manual_review" });
  });
});

describe("mapExportOutcome — finalizeFailed never changes the primary outcome", () => {
  test("failed + finalizeFailed preserves the original failure translation, only adds the warning", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_write_failed", finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: false,
      code: "write_uncertain",
      nextAction: "manual_review",
      warning: "finalization_uncertain",
    });
  });

  test("verification_failed + finalizeFailed preserves the original translation, only adds the warning", () => {
    const outcome: ExportOutcome = { status: "verification_failed", attemptedFields: [], finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toMatchObject({
      success: false,
      code: "verification_failed",
      nextAction: "manual_review",
      warning: "finalization_uncertain",
    });
  });

  test("finalizeFailed: false is indistinguishable from finalizeFailed absent — no warning key", () => {
    const outcome: ExportOutcome = { status: "success", attemptedFields: [], finalizeFailed: false };
    const result = mapExportOutcome(outcome);
    expect(result).not.toHaveProperty("warning");
  });
});

describe("mapExportOutcome — no internal detail ever leaks", () => {
  test.each<ExportOutcome>([
    { status: "concurrent_export" },
    { status: "claim_denied", errorCode: "export_not_available" },
    { status: "success", attemptedFields: ["email", "iban"] },
    { status: "already_current" },
    { status: "verification_failed", attemptedFields: ["email"] },
    { status: "failed", errorCode: "zvoove_write_failed" },
  ])("result never contains attemptedFields, errorCode, or any key outside the closed contract", (outcome) => {
    const result = mapExportOutcome(outcome);
    const allowedKeys = new Set(["success", "code", "nextAction", "warning", "documentStates", "failedStage", "issues"]);
    for (const key of Object.keys(result)) {
      expect(allowedKeys.has(key)).toBe(true);
    }
    expect(result).not.toHaveProperty("attemptedFields");
    expect(result).not.toHaveProperty("errorCode");
  });

  test("every real ExportErrorCode value maps to a defined Office code — no code falls through unmapped", () => {
    const allErrorCodes: ExportErrorCode[] = [
      "export_not_available",
      "applicant_not_exportable",
      "personalnummer_mismatch",
      "personalnummer_mismatch_after_fallback",
      "zvoove_identity_reconciliation_required",
      "zvoove_read_failed",
      "zvoove_response_incompatible",
      "zvoove_link_reconciliation_failed",
      "unsupported_resource_type",
      "invalid_country_mapping",
      "invalid_iban",
      "zvoove_mapping_failed",
      "zvoove_validation_failed",
      "zvoove_write_failed",
      "zvoove_verification_failed",
      "unexpected_error",
    ];

    for (const errorCode of allErrorCodes) {
      const result = mapExportOutcome({ status: "failed", errorCode });
      expect(result.code).toBeDefined();
      expect(result.nextAction).toBeDefined();
    }
  });
});

describe("mapDocumentsOnlyOutcome — closed vocabulary for the documents-only action", () => {
  const states = [{ documentId: "doc-1", state: "exported" as const }];

  test("completed with something newly sent -> documents_exported", () => {
    expect(mapDocumentsOnlyOutcome({ status: "completed", newlyExportedCount: 1, documentStates: states })).toMatchObject({
      success: true,
      code: "documents_exported",
      nextAction: "none",
      documentStates: states,
    });
  });

  test("completed with nothing new to send -> no_documents_to_export (still a success, never an error)", () => {
    expect(mapDocumentsOnlyOutcome({ status: "completed", newlyExportedCount: 0, documentStates: [] })).toMatchObject({
      success: true,
      code: "no_documents_to_export",
      nextAction: "none",
      documentStates: [],
    });
  });

  test("incomplete -> documents_need_attention with the per-document states, not a success", () => {
    const outcome: DocumentsOnlyExportOutcome = {
      status: "incomplete",
      newlyExportedCount: 1,
      documentIssues: [{ documentType: "residence_permit", outcome: "failed" }],
      documentStates: [
        { documentId: "doc-1", state: "exported" },
        { documentId: "doc-2", state: "failed" },
      ],
    };
    expect(mapDocumentsOnlyOutcome(outcome)).toMatchObject({
      success: false,
      code: "documents_need_attention",
      nextAction: "manual_review",
      documentStates: outcome.documentStates,
    });
  });

  test("concurrent_export -> retry_later", () => {
    expect(mapDocumentsOnlyOutcome({ status: "concurrent_export" })).toMatchObject({ success: false, code: "concurrent_export", nextAction: "retry_later" });
  });

  test("claim_denied applicant_not_exportable (workflow is not exported) -> not_exported", () => {
    expect(mapDocumentsOnlyOutcome({ status: "claim_denied", errorCode: "applicant_not_exportable" })).toMatchObject({
      success: false,
      code: "not_exported",
      nextAction: "correct_data",
    });
  });

  test("claim_denied export_not_available (missing/foreign applicant, no link) -> the same neutral export_unavailable", () => {
    expect(mapDocumentsOnlyOutcome({ status: "claim_denied", errorCode: "export_not_available" })).toMatchObject({
      success: false,
      code: "export_unavailable",
      nextAction: "manual_review",
    });
  });

  test.each<ExportErrorCode>(["personalnummer_mismatch", "personalnummer_mismatch_after_fallback", "zvoove_identity_reconciliation_required"])(
    "failed / %s -> identity_reconciliation_required",
    (errorCode) => {
      expect(mapDocumentsOnlyOutcome({ status: "failed", errorCode })).toMatchObject({
        success: false,
        code: "identity_reconciliation_required",
        nextAction: "manual_review",
      });
    },
  );

  test.each<ExportErrorCode>(["zvoove_link_reconciliation_failed", "unexpected_error"])("failed / %s -> unexpected_error", (errorCode) => {
    expect(mapDocumentsOnlyOutcome({ status: "failed", errorCode })).toMatchObject({ success: false, code: "unexpected_error", nextAction: "manual_review" });
  });

  test("finalizeFailed only ever adds the warning", () => {
    expect(mapDocumentsOnlyOutcome({ status: "completed", newlyExportedCount: 1, documentStates: states, finalizeFailed: true })).toMatchObject({
      code: "documents_exported",
      warning: "finalization_uncertain",
    });
  });

  test("no internal detail leaks: only success/code/nextAction/warning/documentStates", () => {
    const outcomes: DocumentsOnlyExportOutcome[] = [
      { status: "completed", newlyExportedCount: 1, documentStates: states },
      { status: "incomplete", newlyExportedCount: 0, documentIssues: [{ documentType: "x", outcome: "failed" }], documentStates: states },
      { status: "failed", errorCode: "zvoove_write_failed" },
      { status: "claim_denied", errorCode: "export_not_available" },
    ];
    for (const outcome of outcomes) {
      for (const key of Object.keys(mapDocumentsOnlyOutcome(outcome))) {
        expect(["success", "code", "nextAction", "warning", "documentStates", "failedStage", "issues"]).toContain(key);
      }
    }
  });
});

describe("requestZvooveDocumentExport", () => {
  test("a malformed applicantId is rejected before the service is ever called", async () => {
    expect(await requestZvooveDocumentExport("nope", OFFICE_USER_ID, BRANCH)).toEqual({ success: false, code: "invalid_request", nextAction: "none" });
    expect(mockExportDocumentsForApplicant).not.toHaveBeenCalled();
  });

  test("calls the documents-only service with (applicantId, branch, officeUserId) taken from the session values, and never the applicant export", async () => {
    mockExportDocumentsForApplicant.mockResolvedValue({ status: "completed", newlyExportedCount: 0, documentStates: [] });

    const result = await requestZvooveDocumentExport(APPLICANT_ID, OFFICE_USER_ID, BRANCH);

    expect(mockExportDocumentsForApplicant).toHaveBeenCalledWith(APPLICANT_ID, BRANCH, OFFICE_USER_ID);
    expect(mockExportApplicantToZvoove).not.toHaveBeenCalled();
    expect(result.code).toBe("no_documents_to_export");
  });
});
