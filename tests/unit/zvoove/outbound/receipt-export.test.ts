import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { runReceiptExportStep } from "@/lib/zvoove/outbound/receipt-export";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import { verifyRemoteDocumentPresence } from "@/lib/zvoove/outbound/document-presence";
import {
  findSettledReceiptExport,
  getFinalizedReceiptForExport,
  hasPriorReceiptUploadAttempt,
  recordReceiptExportResult,
} from "@/lib/zvoove/outbound/receipt-export-rpc";
import { isReceiptExportEnabled } from "@/lib/zvoove/outbound/receipt-export-gate";

vi.mock("@/lib/receipt/receipt-service", () => ({ loadVerifiedReceiptBytes: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({ exportDocumentToCandidate: vi.fn(), listCandidateFileIdentities: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({ exportDocumentToEmployee: vi.fn(), listEmployeeDocuments: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/document-presence")>()),
  verifyRemoteDocumentPresence: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/receipt-export-rpc", () => ({
  findSettledReceiptExport: vi.fn(),
  getFinalizedReceiptForExport: vi.fn(),
  hasPriorReceiptUploadAttempt: vi.fn(),
  recordReceiptExportResult: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/receipt-export-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/receipt-export-gate")>()),
  isReceiptExportEnabled: vi.fn(),
}));

const mockGate = vi.mocked(isReceiptExportEnabled);
const mockGetReceipt = vi.mocked(getFinalizedReceiptForExport);
const mockBytes = vi.mocked(loadVerifiedReceiptBytes);
const mockSettled = vi.mocked(findSettledReceiptExport);
const mockHasPrior = vi.mocked(hasPriorReceiptUploadAttempt);
const mockRecord = vi.mocked(recordReceiptExportResult);
const mockCandidate = vi.mocked(exportDocumentToCandidate);
const mockPresence = vi.mocked(verifyRemoteDocumentPresence);

const SHA = "a".repeat(64);
const REF = {
  receiptId: "receipt-1",
  applicantId: "applicant-1",
  storagePath: "applicant-1/receipt-1-token.pdf",
  pdfSha256: SHA,
  byteSize: 5,
  submittedAt: "2026-10-14T08:30:15.123456Z",
};
const PARAMS = {
  claimToken: "claim-1",
  applicantId: "applicant-1",
  officeBranch: "Mannheim",
  resolvedResourceType: "candidate" as const,
  resolvedResourceId: "300000001",
  claimDeadlineMs: Date.now() + 270_000,
};
const BYTES = Buffer.from("%PDF-");
const ISSUE_FAILED = { documentType: "submission_receipt", outcome: "failed" };
const ISSUE_RECON = { documentType: "submission_receipt", outcome: "reconciliation_required" };

beforeEach(() => {
  vi.clearAllMocks();
  mockGate.mockReturnValue(true);
  mockGetReceipt.mockResolvedValue({ ref: REF, exportState: "not_exported" });
  mockBytes.mockResolvedValue({ ok: true, bytes: BYTES });
  mockSettled.mockResolvedValue(null);
  mockHasPrior.mockResolvedValue(false);
  mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 0 } as never);
  mockRecord.mockResolvedValue({ recorded: true, id: "row-1" });
  mockCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 11, zvooveContactDbId: 0 });
});

describe("gate", () => {
  test("a closed gate does nothing at all: no read, no bytes, no upload", async () => {
    mockGate.mockReturnValue(false);
    expect(await runReceiptExportStep(PARAMS)).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockGetReceipt).not.toHaveBeenCalled();
    expect(mockBytes).not.toHaveBeenCalled();
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("the gate is asked for the candidate target", async () => {
    await runReceiptExportStep(PARAMS);
    expect(mockGate).toHaveBeenCalledWith("candidate");
  });
});

describe("export of a finalized receipt as PE", () => {
  test("candidate: Kontakt type PE, controlled filename, PDF, the receipt's own checksum", async () => {
    const result = await runReceiptExportStep(PARAMS);

    expect(result).toEqual({ newlyExportedCount: 1, issue: null });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
    expect(mockCandidate).toHaveBeenCalledWith({
      candidateResourceId: "300000001",
      kontaktType: "PE",
      fileBuffer: BYTES,
      filename: "Einreichungsnachweis_2026-10-14.pdf",
      mimeType: "application/pdf",
      expectedSha256: SHA,
      correlation: { attemptId: undefined, documentType: "submission_receipt" },
    });
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        claimToken: "claim-1",
        applicantId: "applicant-1",
        submissionReceiptId: "receipt-1",
        sha256Checksum: SHA,
        resolvedResourceType: "candidate",
        resolvedResourceId: "300000001",
        documentRoute: "PE",
        status: "success",
        zvooveKontaktId: 7,
        zvooveContactId: 11,
        zvooveContactDbId: 0,
      }),
    );
  });

  test("the filename never carries applicant data", async () => {
    await runReceiptExportStep(PARAMS);
    expect(mockCandidate.mock.calls[0][0].filename).toMatch(/^Einreichungsnachweis_\d{4}-\d{2}-\d{2}\.pdf$/);
  });

  test("a legacy applicant without any receipt has nothing to export (none is required)", async () => {
    mockGetReceipt.mockResolvedValue(null);
    expect(await runReceiptExportStep(PARAMS)).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockCandidate).not.toHaveBeenCalled();
  });

  test("a receipt that exists but is not generated yet is reported with its own reason, never silently skipped", async () => {
    mockGetReceipt.mockResolvedValue("not_ready");
    expect(await runReceiptExportStep(PARAMS)).toEqual({
      newlyExportedCount: 0,
      issue: { documentType: "submission_receipt", outcome: "failed", reason: "receipt_not_ready" },
    });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("an unreadable receipt state is an issue, never silently 'nothing to do'", async () => {
    mockGetReceipt.mockResolvedValue("error");
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(mockCandidate).not.toHaveBeenCalled();
  });

  test.each(["storage_unavailable", "integrity_failed"] as const)("stored bytes that fail verification (%s) are never sent", async (reason) => {
    mockBytes.mockResolvedValue({ ok: false, reason });
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});

describe("idempotency and uncertain outcomes", () => {
  test("an exact settled success is never re-sent", async () => {
    mockSettled.mockResolvedValue({ status: "success", zvooveContactId: 1, zvooveContactDbId: 0 });
    expect(await runReceiptExportStep(PARAMS)).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("a settled reconciliation_required is blocked from automatic retry and reported", async () => {
    mockSettled.mockResolvedValue({ status: "reconciliation_required", zvooveContactId: null, zvooveContactDbId: null });
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_RECON });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockPresence).not.toHaveBeenCalled();
  });

  test("an unreadable settled lookup sends nothing", async () => {
    mockSettled.mockResolvedValue("error");
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(mockCandidate).not.toHaveBeenCalled();
  });

  test("an uncertain upload is recorded reconciliation_required, reported, and attempted exactly once", async () => {
    mockCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload", zvooveKontaktId: 7 } as never);
    const result = await runReceiptExportStep(PARAMS);
    expect(result).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_RECON });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload", zvooveKontaktId: 7 }),
    );
  });

  test.each([
    ["a definitive upload rejection", { outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 422, failureStage: "file_upload" }, "upload_rejected", "file_upload"],
    ["a missing connection/operator configuration", { outcome: "failed", errorCode: "configuration_error", failureStage: "contact_create" }, "destination_not_configured", "contact_create"],
    ["a file above the size limit", { outcome: "failed", failureStage: "precheck" }, "too_large", "precheck"],
    ["a network failure", { outcome: "failed", errorCode: "network_error", failureStage: "contact_lookup" }, "upload_failed", "contact_lookup"],
    ["an uncertain upload", { outcome: "reconciliation_required", errorCode: "timeout", failureStage: "file_upload" }, "uncertain", "file_upload"],
  ])("%s is reported with a closed Office-safe reason and stage, never a raw code", async (_name, adapter, reason, stage) => {
    mockCandidate.mockResolvedValue(adapter as never);
    const result = await runReceiptExportStep(PARAMS);
    expect(result.issue).toMatchObject({ documentType: "submission_receipt", reason, failureStage: stage });
    expect(JSON.stringify(result)).not.toMatch(/errorCode|errorHttpStatus|422|timeout/);
  });

  test("a failed PE Kontakt create is a recorded, reported receipt issue, never a failure of the documents", async () => {
    mockCandidate.mockResolvedValue({ outcome: "failed", errorCode: "configuration_error", failureStage: "contact_create" } as never);
    const result = await runReceiptExportStep(PARAMS);
    expect(result).toMatchObject({ newlyExportedCount: 0, issue: { documentType: "submission_receipt", outcome: "failed", reason: "destination_not_configured" } });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", failureStage: "contact_create" }));
  });

  test("any other contact_create-stage failure is still a recorded, reported failure", async () => {
    mockCandidate.mockResolvedValue({ outcome: "failed", errorCode: "network_error", failureStage: "contact_lookup" } as never);
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ issue: ISSUE_FAILED });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  });

  test("a clean failure is recorded failed (retryable) and reported", async () => {
    mockCandidate.mockResolvedValue({ outcome: "failed", errorCode: "network_error", failureStage: "contact_lookup" } as never);
    const result = await runReceiptExportStep(PARAMS);
    expect(result).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", failureStage: "contact_lookup" }));
  });

  test("an outcome that cannot be durably recorded is never treated as success", async () => {
    mockRecord.mockResolvedValue({ recorded: false });
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_RECON });
  });

  test("a first export reads the candidate's files too: an identical copy already there (even in another PE Kontakt) is adopted, nothing is uploaded", async () => {
    mockPresence.mockResolvedValue({ outcome: "found", file: { contactId: 41, contactDbId: 2 }, matchingFiles: 1 } as never);
    expect(await runReceiptExportStep(PARAMS)).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "success", zvooveContactId: 41, resolvedResourceType: "candidate" }));
  });

  test("a first export whose file list cannot be read is best effort: it still uploads (a retry or a converted applicant would not)", async () => {
    mockPresence.mockResolvedValue({ outcome: "unknown", reason: "too_many_files" } as never);
    expect(await runReceiptExportStep(PARAMS)).toEqual({ newlyExportedCount: 1, issue: null });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
  });

  test("a retry after a possibly-landed upload first reads Zvoove: an identical copy is adopted, nothing is sent", async () => {
    mockHasPrior.mockResolvedValue(true);
    mockPresence.mockResolvedValue({ outcome: "found", file: { contactId: 55, contactDbId: 0 }, matchingFiles: 1 } as never);
    const result = await runReceiptExportStep(PARAMS);
    expect(result).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "success", zvooveContactId: 55, zvooveContactDbId: 0 }));
  });

  test("a retry whose Zvoove listing cannot be read sends nothing", async () => {
    mockHasPrior.mockResolvedValue(true);
    mockPresence.mockResolvedValue({ outcome: "unknown", reason: "listing_failed" } as never);
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(mockCandidate).not.toHaveBeenCalled();
  });

  test("a retry with no identical copy found proceeds with the upload", async () => {
    mockHasPrior.mockResolvedValue(true);
    mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 3 } as never);
    expect(await runReceiptExportStep(PARAMS)).toEqual({ newlyExportedCount: 1, issue: null });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
  });

  test("not enough claim time left: not attempted, reported, nothing recorded", async () => {
    const result = await runReceiptExportStep({ ...PARAMS, claimDeadlineMs: Date.now() + 1_000 });
    expect(result).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("an unexpected exception never escapes and never sends anything further", async () => {
    mockBytes.mockRejectedValue(new Error("boom with Max Mustermann"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runReceiptExportStep(PARAMS)).toMatchObject({ newlyExportedCount: 0, issue: ISSUE_FAILED });
    expect(JSON.stringify(error.mock.calls)).not.toContain("Mustermann");
    expect(mockCandidate).not.toHaveBeenCalled();
  });
});

describe("an applicant converted to an employee still gets the candidate's PE Kontakt", () => {
  const CONVERTED = { ...PARAMS, resolvedResourceType: "employee" as const, resolvedResourceId: "300000001" };

  test("the candidate adapter is used with the same numeric id, never the employee file endpoint", async () => {
    mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 0 } as never);
    expect(await runReceiptExportStep(CONVERTED)).toEqual({ newlyExportedCount: 1, issue: null });
    expect(mockCandidate).toHaveBeenCalledTimes(1);
    expect(mockCandidate).toHaveBeenCalledWith(expect.objectContaining({ candidateResourceId: "300000001", kontaktType: "PE", mimeType: "application/pdf" }));
    expect(vi.mocked(exportDocumentToEmployee)).not.toHaveBeenCalled();
  });

  test("the audit row keeps the resolved employee identity and carries no Kontakt id (the database refuses one)", async () => {
    mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 0 } as never);
    await runReceiptExportStep(CONVERTED);
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ resolvedResourceType: "employee", resolvedResourceId: "300000001", documentRoute: "PE", status: "success" }));
    expect(mockRecord.mock.calls[0][0]).not.toHaveProperty("zvooveKontaktId");
  });

  test("the Kontakt's files are always read first: a copy sent while still a candidate is adopted, nothing is uploaded twice", async () => {
    mockPresence.mockResolvedValue({ outcome: "found", file: { contactId: 55, contactDbId: 0 }, matchingFiles: 1 } as never);
    expect(await runReceiptExportStep(CONVERTED)).toEqual({ newlyExportedCount: 0, issue: null });
    expect(mockPresence).toHaveBeenCalledTimes(1);
    expect(mockCandidate).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "success", zvooveContactId: 55, resolvedResourceType: "employee" }));
  });

  test("an unreadable file listing sends nothing", async () => {
    mockPresence.mockResolvedValue({ outcome: "unknown", reason: "listing_failed" } as never);
    expect(await runReceiptExportStep(CONVERTED)).toMatchObject({ newlyExportedCount: 0, issue: { outcome: "failed" } });
    expect(mockCandidate).not.toHaveBeenCalled();
  });

  test("an uncertain upload is recorded reconciliation_required without a Kontakt id", async () => {
    mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 0 } as never);
    mockCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout", failureStage: "file_upload", zvooveKontaktId: 7 } as never);
    expect(await runReceiptExportStep(CONVERTED)).toMatchObject({ issue: { outcome: "reconciliation_required" } });
    expect(mockRecord.mock.calls[0][0]).not.toHaveProperty("zvooveKontaktId");
  });
});
