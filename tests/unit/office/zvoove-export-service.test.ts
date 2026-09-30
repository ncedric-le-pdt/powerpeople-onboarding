import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { mockExportApplicantToZvoove } = vi.hoisted(() => ({ mockExportApplicantToZvoove: vi.fn() }));

vi.mock("@/lib/zvoove/outbound/export-service", () => ({
  exportApplicantToZvoove: mockExportApplicantToZvoove,
}));

import { requestZvooveExport, mapExportOutcome } from "@/lib/office/zvoove-export-service";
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
  "zvoove_read_failed",
  "zvoove_link_reconciliation_failed",
  "unexpected_error",
];

beforeEach(() => {
  mockExportApplicantToZvoove.mockReset();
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
    expect(mapExportOutcome(outcome)).toEqual({ success: true, code: "exported", nextAction: "none" });
  });

  test("success + finalizeFailed -> exported / none + finalization_uncertain warning", () => {
    const outcome: ExportOutcome = { status: "success", attemptedFields: ["email"], finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toEqual({
      success: true,
      code: "exported",
      nextAction: "none",
      warning: "finalization_uncertain",
    });
  });

  test("already_current -> already_current / none", () => {
    const outcome: ExportOutcome = { status: "already_current" };
    expect(mapExportOutcome(outcome)).toEqual({ success: true, code: "already_current", nextAction: "none" });
  });

  test("already_current + finalizeFailed -> already_current / none + warning", () => {
    const outcome: ExportOutcome = { status: "already_current", finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toEqual({
      success: true,
      code: "already_current",
      nextAction: "none",
      warning: "finalization_uncertain",
    });
  });

  test("concurrent_export -> concurrent_export / retry_later, never a warning field", () => {
    const outcome: ExportOutcome = { status: "concurrent_export" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "concurrent_export", nextAction: "retry_later" });
  });

  test("claim_denied / export_not_available -> export_unavailable / manual_review", () => {
    const outcome: ExportOutcome = { status: "claim_denied", errorCode: "export_not_available" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "export_unavailable", nextAction: "manual_review" });
  });

  test("claim_denied / applicant_not_exportable -> not_export_ready / correct_data", () => {
    const outcome: ExportOutcome = { status: "claim_denied", errorCode: "applicant_not_exportable" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "not_export_ready", nextAction: "correct_data" });
  });

  test("claim_denied / required_documents_not_verified (Ticket T11) -> required_documents_pending / correct_data", () => {
    const outcome: ExportOutcome = { status: "claim_denied", errorCode: "required_documents_not_verified" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "required_documents_pending", nextAction: "correct_data" });
  });

  test("identity reconciliation required -> identity_reconciliation_required / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_identity_reconciliation_required" };
    expect(mapExportOutcome(outcome)).toEqual({
      success: false,
      code: "identity_reconciliation_required",
      nextAction: "manual_review",
    });
  });

  test.each(DATA_INVALID_CODES)("failed / %s -> data_invalid / correct_data", (errorCode) => {
    const outcome: ExportOutcome = { status: "failed", errorCode };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "data_invalid", nextAction: "correct_data" });
  });

  test("zvoove_write_failed -> write_uncertain / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_write_failed" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "write_uncertain", nextAction: "manual_review" });
  });

  test("zvoove_verification_failed -> write_unconfirmed / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_verification_failed" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "write_unconfirmed", nextAction: "manual_review" });
  });

  test("zvoove_social_insurance_update_blocked -> social_insurance_manual_review / manual_review", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_social_insurance_update_blocked" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "social_insurance_manual_review", nextAction: "manual_review" });
  });

  test("verification_failed status -> verification_failed / manual_review", () => {
    const outcome: ExportOutcome = { status: "verification_failed", attemptedFields: ["iban"] };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "verification_failed", nextAction: "manual_review" });
  });

  test("partial_success (Ticket T11 — structured succeeded, a document did not) -> document_transfer_incomplete / manual_review, never success", () => {
    const outcome: ExportOutcome = {
      status: "partial_success",
      attemptedFields: [],
      documentIssues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }],
    };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "document_transfer_incomplete", nextAction: "manual_review" });
  });

  test("partial_success + finalizeFailed preserves document_transfer_incomplete, only adds the warning", () => {
    const outcome: ExportOutcome = {
      status: "partial_success",
      attemptedFields: [],
      documentIssues: [{ documentType: "infection_protection_instruction", outcome: "failed" }],
      finalizeFailed: true,
    };
    expect(mapExportOutcome(outcome)).toEqual({
      success: false,
      code: "document_transfer_incomplete",
      nextAction: "manual_review",
      warning: "finalization_uncertain",
    });
  });

  test.each(UNEXPECTED_ERROR_CODES)("failed / %s -> unexpected_error / manual_review", (errorCode) => {
    const outcome: ExportOutcome = { status: "failed", errorCode };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "unexpected_error", nextAction: "manual_review" });
  });
});

describe("mapExportOutcome — zvoove_read_failed / zvoove_link_reconciliation_failed are never treated as a data problem", () => {
  test("zvoove_read_failed is genuinely operational (network/timeout/auth/server), never a PP data issue — Office must not be told to correct data", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_read_failed" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "unexpected_error", nextAction: "manual_review" });
  });

  test("zvoove_link_reconciliation_failed has no applicant-editable field to correct — Office must not be told to correct data", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_link_reconciliation_failed" };
    expect(mapExportOutcome(outcome)).toEqual({ success: false, code: "unexpected_error", nextAction: "manual_review" });
  });
});

describe("mapExportOutcome — finalizeFailed never changes the primary outcome", () => {
  test("failed + finalizeFailed preserves the original failure translation, only adds the warning", () => {
    const outcome: ExportOutcome = { status: "failed", errorCode: "zvoove_write_failed", finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toEqual({
      success: false,
      code: "write_uncertain",
      nextAction: "manual_review",
      warning: "finalization_uncertain",
    });
  });

  test("verification_failed + finalizeFailed preserves the original translation, only adds the warning", () => {
    const outcome: ExportOutcome = { status: "verification_failed", attemptedFields: [], finalizeFailed: true };
    expect(mapExportOutcome(outcome)).toEqual({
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
    const allowedKeys = new Set(["success", "code", "nextAction", "warning"]);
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
      "zvoove_link_reconciliation_failed",
      "unsupported_resource_type",
      "invalid_country_mapping",
      "invalid_iban",
      "zvoove_mapping_failed",
      "zvoove_validation_failed",
      "zvoove_write_failed",
      "zvoove_verification_failed",
      "zvoove_social_insurance_update_blocked",
      "unexpected_error",
    ];

    for (const errorCode of allErrorCodes) {
      const result = mapExportOutcome({ status: "failed", errorCode });
      expect(result.code).toBeDefined();
      expect(result.nextAction).toBeDefined();
    }
  });
});
