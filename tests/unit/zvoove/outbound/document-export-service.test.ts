import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { downloadDocumentBytes, loadStoredDocument } from "@/lib/zvoove/outbound/document-bytes";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import { findSettledDocumentExport, getApplicantDocumentsForExport, recordDocumentExportResult } from "@/lib/zvoove/outbound/document-export-rpc";

vi.mock("@/lib/zvoove/outbound/document-bytes", () => ({
  downloadDocumentBytes: vi.fn(),
  loadStoredDocument: vi.fn(),
  sha256Hex: vi.fn(() => "checksumhash"),
}));
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({ exportDocumentToCandidate: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({ exportDocumentToEmployee: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-export-rpc", () => ({
  findSettledDocumentExport: vi.fn(),
  getApplicantDocumentsForExport: vi.fn(),
  recordDocumentExportResult: vi.fn(),
}));

const mockDownload = vi.mocked(downloadDocumentBytes);
const mockLoadStored = vi.mocked(loadStoredDocument);
const mockExportCandidate = vi.mocked(exportDocumentToCandidate);
const mockExportEmployee = vi.mocked(exportDocumentToEmployee);
const mockFindSettled = vi.mocked(findSettledDocumentExport);
const mockGetDocuments = vi.mocked(getApplicantDocumentsForExport);
const mockRecord = vi.mocked(recordDocumentExportResult);

const PARAMS = {
  claimToken: "claim-1",
  applicantId: "applicant-1",
  officeBranch: "Mannheim",
  resolvedResourceType: "candidate" as const,
  resolvedResourceId: "100007136",
};

const VERIFIED_IDENTITY_DOC = {
  requirementId: "req-1",
  documentType: "identity_document",
  isRequired: true,
  documentId: "doc-1",
  status: "verified" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadStored.mockResolvedValue({ storagePath: "path/1", mimeType: "application/pdf", originalFilename: "id.pdf" });
  mockDownload.mockResolvedValue(Buffer.from("bytes"));
  mockFindSettled.mockResolvedValue(null);
  mockRecord.mockResolvedValue({ recorded: true, id: "export-1" });
});

describe("runDocumentExportPhase — no eligible documents", () => {
  test("zero requirements at all -> clear", async () => {
    mockGetDocuments.mockResolvedValue([]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });

  test("a document type with no confirmed route is skipped, never blocks, never uploaded", async () => {
    mockGetDocuments.mockResolvedValue([
      { requirementId: "r1", documentType: "driver_license", isRequired: false, documentId: "doc-9", status: "verified" },
    ]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — eligibility gate re-enforced (defense in depth)", () => {
  test("a blocked required document (should be unreachable given the claim-acquire gate) still reports as an issue, never silently exported", async () => {
    mockGetDocuments.mockResolvedValue([{ ...VERIFIED_IDENTITY_DOC, status: "rejected" }]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "issues", issues: [{ documentType: "identity_document", outcome: "failed" }] });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — idempotency", () => {
  test("a document already settled at success is skipped — never re-uploaded", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockFindSettled.mockResolvedValue({ status: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });

  test("a document already settled at reconciliation_required is skipped but still reported as an issue", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockFindSettled.mockResolvedValue({ status: "reconciliation_required", zvooveKontaktId: null, zvooveContactId: null, zvooveContactDbId: null });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "issues", issues: [{ documentType: "identity_document", outcome: "reconciliation_required" }] });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });

  test("a replacement document (different checksum) is exported normally, not suppressed by the prior version's settled row", async () => {
    // findSettledDocumentExport is itself keyed by checksum — a fresh
    // upload with a different checksum simply never matches a prior
    // settled row, so this test asserts the export proceeds when no
    // settled row is found (the realistic behavior for a replacement).
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockFindSettled.mockResolvedValue(null);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear" });
    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
  });
});

describe("runDocumentExportPhase — recording discipline", () => {
  test("a successful adapter outcome that could not be durably recorded becomes reconciliation_required, never a silent success", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });
    mockRecord.mockResolvedValue({ recorded: false });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "issues", issues: [{ documentType: "identity_document", outcome: "reconciliation_required" }] });
  });

  test("a clean failed adapter outcome is recorded and reported as an issue", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "issues", issues: [{ documentType: "identity_document", outcome: "failed" }] });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  });

  test("Ticket T11.1 — a failed candidate adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "not_found" });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "not_found" }));
  });

  test("Ticket T11.1 — a reconciliation_required candidate adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "issues", issues: [{ documentType: "identity_document", outcome: "reconciliation_required" }] });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "timeout" }));
  });

  test("Ticket T11.1 — a failed employee adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "failed", errorCode: "server_error" });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "server_error" }));
  });

  test("Ticket T11.2 — a failed candidate adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult alongside errorCode", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 400 });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 400 }));
  });

  test("Ticket T11.2 — a reconciliation_required candidate adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422 });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422 }),
    );
  });

  test("Ticket T11.2 — a failed employee adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 409 });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 409 }));
  });

  test("Ticket T11.2 — a timeout (no HTTP status) candidate outcome passes errorHttpStatus as undefined, never a fabricated number", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout" });

    await runDocumentExportPhase(PARAMS);

    const call = mockRecord.mock.calls[0][0];
    expect(call.errorCode).toBe("timeout");
    expect(call.errorHttpStatus).toBeUndefined();
  });

  test("Ticket T11.2 — a success outcome never includes an errorHttpStatus field in the record call", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    await runDocumentExportPhase(PARAMS);

    const call = mockRecord.mock.calls[0][0];
    expect(call).not.toHaveProperty("errorHttpStatus");
    expect(call).not.toHaveProperty("errorCode");
  });

  test("a Storage download failure is recorded as a failed issue without ever calling the adapter", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockDownload.mockResolvedValue(null);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "issues", issues: [{ documentType: "identity_document", outcome: "failed" }] });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — employee routing", () => {
  test("an employee-resolved export calls the employee adapter, never the candidate one, and never sets a Kontakt id", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "success", zvooveContactId: 4, zvooveContactDbId: 5 });

    const result = await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(result).toEqual({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockExportEmployee).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedResourceType: "employee", documentRoute: "identity_document", zvooveContactId: 4, zvooveContactDbId: 5 }),
    );
    expect(mockRecord.mock.calls[0][0]).not.toHaveProperty("zvooveKontaktId");
  });
});

describe("runDocumentExportPhase — read failure", () => {
  test("an inability to even read applicant document state is a phase_error, never silently clear", async () => {
    mockGetDocuments.mockResolvedValue(null);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "phase_error" });
  });
});
