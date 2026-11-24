import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { runReceiptExportStep } from "@/lib/zvoove/outbound/receipt-export";
import { downloadDocumentBytes, loadStoredDocument } from "@/lib/zvoove/outbound/document-bytes";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  hasExportEvidenceOnAnotherTarget,
  hasPriorUploadAttempt,
  recordDocumentExportResult,
} from "@/lib/zvoove/outbound/document-export-rpc";

vi.mock("@/lib/zvoove/outbound/receipt-export", () => ({ runReceiptExportStep: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-bytes", () => ({
  downloadDocumentBytes: vi.fn(),
  loadStoredDocument: vi.fn(),
  sha256Hex: vi.fn(() => "checksumhash"),
}));
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({ exportDocumentToCandidate: vi.fn(), listCandidateFileIdentities: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({ exportDocumentToEmployee: vi.fn(), listEmployeeDocuments: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-export-rpc", () => ({
  findSettledDocumentExport: vi.fn(),
  getApplicantDocumentsForExport: vi.fn(),
  getLohnRejectedDocumentIds: vi.fn(),
  hasExportEvidenceOnAnotherTarget: vi.fn(),
  hasPriorUploadAttempt: vi.fn(),
  recordDocumentExportResult: vi.fn(),
}));

const mockReceipt = vi.mocked(runReceiptExportStep);
const ACQUIRED_AT = Date.now();
const PARAMS = {
  claimToken: "claim-1",
  applicantId: "applicant-1",
  officeBranch: "Mannheim",
  resolvedResourceType: "candidate" as const,
  resolvedResourceId: "100007136",
  claimAcquiredAtMs: ACQUIRED_AT,
};
const GB_DOC = {
  requirementId: "req-1",
  documentType: "infection_protection_instruction",
  isRequired: true,
  documentId: "doc-1",
  status: "verified" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadStoredDocument).mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "b.pdf", fileSize: 5 });
  vi.mocked(downloadDocumentBytes).mockResolvedValue(Buffer.from("bytes"));
  vi.mocked(findSettledDocumentExport).mockResolvedValue(null);
  vi.mocked(hasPriorUploadAttempt).mockResolvedValue(false);
  vi.mocked(hasExportEvidenceOnAnotherTarget).mockResolvedValue(false);
  vi.mocked(getLohnRejectedDocumentIds).mockResolvedValue(new Set());
  vi.mocked(recordDocumentExportResult).mockResolvedValue({ recorded: true, id: "x" });
  vi.mocked(exportDocumentToCandidate).mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 0 });
  mockReceipt.mockResolvedValue({ newlyExportedCount: 0, issue: null });
});

describe("the receipt step inside the document-export phase", () => {
  test("runs after the documents, under the same claim and target, with the claim's deadline", async () => {
    vi.mocked(getApplicantDocumentsForExport).mockResolvedValue([GB_DOC]);

    await runDocumentExportPhase(PARAMS);

    expect(mockReceipt).toHaveBeenCalledTimes(1);
    expect(mockReceipt).toHaveBeenCalledWith({
      claimToken: "claim-1",
      applicantId: "applicant-1",
      officeBranch: "Mannheim",
      resolvedResourceType: "candidate",
      resolvedResourceId: "100007136",
      claimDeadlineMs: ACQUIRED_AT + 270_000,
    });
    expect(vi.mocked(exportDocumentToCandidate).mock.invocationCallOrder[0]).toBeLessThan(mockReceipt.mock.invocationCallOrder[0]);
  });

  test("runs even when the applicant has no document at all", async () => {
    vi.mocked(getApplicantDocumentsForExport).mockResolvedValue([]);
    await runDocumentExportPhase(PARAMS);
    expect(mockReceipt).toHaveBeenCalledTimes(1);
  });

  test("a transferred receipt counts as newly exported", async () => {
    vi.mocked(getApplicantDocumentsForExport).mockResolvedValue([]);
    mockReceipt.mockResolvedValue({ newlyExportedCount: 1, issue: null });
    expect(await runDocumentExportPhase(PARAMS)).toEqual({ outcome: "clear", states: [], newlyExportedCount: 1 });
  });

  test("a receipt issue surfaces as an issue and does not touch the document results", async () => {
    vi.mocked(getApplicantDocumentsForExport).mockResolvedValue([GB_DOC]);
    mockReceipt.mockResolvedValue({ newlyExportedCount: 0, issue: { documentType: "submission_receipt", outcome: "reconciliation_required" } });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({
      outcome: "issues",
      issues: [{ documentType: "submission_receipt", outcome: "reconciliation_required" }],
      newlyExportedCount: 1,
      states: [{ documentId: "doc-1", state: "exported" }],
    });
  });

  test("with the gate closed the step is inert: results are exactly what they were before the receipt existed", async () => {
    vi.mocked(getApplicantDocumentsForExport).mockResolvedValue([GB_DOC]);
    expect(await runDocumentExportPhase(PARAMS)).toEqual({
      outcome: "clear",
      states: [{ documentId: "doc-1", state: "exported" }],
      newlyExportedCount: 1,
    });
  });

  test("the step is not reached when the document list cannot be read", async () => {
    vi.mocked(getApplicantDocumentsForExport).mockResolvedValue(null);
    expect(await runDocumentExportPhase(PARAMS)).toEqual({ outcome: "phase_error" });
    expect(mockReceipt).not.toHaveBeenCalled();
  });
});
