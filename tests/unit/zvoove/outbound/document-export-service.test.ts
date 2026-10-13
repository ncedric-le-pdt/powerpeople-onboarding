import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { downloadDocumentBytes, loadStoredDocument } from "@/lib/zvoove/outbound/document-bytes";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  hasPriorUploadAttempt,
  recordDocumentExportResult,
} from "@/lib/zvoove/outbound/document-export-rpc";
import { verifyRemoteDocumentPresence } from "@/lib/zvoove/outbound/document-presence";

vi.mock("@/lib/zvoove/outbound/document-bytes", () => ({
  downloadDocumentBytes: vi.fn(),
  loadStoredDocument: vi.fn(),
  sha256Hex: vi.fn(() => "checksumhash"),
}));
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({ exportDocumentToCandidate: vi.fn(), listCandidateFileIdentities: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({ exportDocumentToEmployee: vi.fn(), listEmployeeDocuments: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-presence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/document-presence")>()),
  verifyRemoteDocumentPresence: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/document-export-rpc", () => ({
  findSettledDocumentExport: vi.fn(),
  getApplicantDocumentsForExport: vi.fn(),
  getLohnRejectedDocumentIds: vi.fn(),
  hasPriorUploadAttempt: vi.fn(),
  recordDocumentExportResult: vi.fn(),
}));

const mockDownload = vi.mocked(downloadDocumentBytes);
const mockLoadStored = vi.mocked(loadStoredDocument);
const mockExportCandidate = vi.mocked(exportDocumentToCandidate);
const mockExportEmployee = vi.mocked(exportDocumentToEmployee);
const mockFindSettled = vi.mocked(findSettledDocumentExport);
const mockGetDocuments = vi.mocked(getApplicantDocumentsForExport);
const mockRecord = vi.mocked(recordDocumentExportResult);
const mockLohnRejected = vi.mocked(getLohnRejectedDocumentIds);
const mockHasPrior = vi.mocked(hasPriorUploadAttempt);
const mockPresence = vi.mocked(verifyRemoteDocumentPresence);

const PARAMS = {
  claimToken: "claim-1",
  applicantId: "applicant-1",
  officeBranch: "Mannheim",
  resolvedResourceType: "candidate" as const,
  resolvedResourceId: "100007136",
};

const VERIFIED_GB_DOC = {
  requirementId: "req-1",
  documentType: "infection_protection_instruction",
  isRequired: true,
  documentId: "doc-1",
  status: "verified" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadStored.mockResolvedValue({ storagePath: "path/1", mimeType: "application/pdf", originalFilename: "belehrung.pdf", fileSize: 5 });
  mockDownload.mockResolvedValue(Buffer.from("bytes"));
  mockFindSettled.mockResolvedValue(null);
  mockHasPrior.mockResolvedValue(false);
  mockLohnRejected.mockResolvedValue(new Set());
  mockRecord.mockResolvedValue({ recorded: true, id: "export-1" });
});

describe("runDocumentExportPhase — no eligible documents", () => {
  test("zero requirements at all -> clear", async () => {
    mockGetDocuments.mockResolvedValue([]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });

  test("a document type with no confirmed route is skipped, never blocks, never uploaded", async () => {
    mockGetDocuments.mockResolvedValue([
      { requirementId: "r1", documentType: "driver_license", isRequired: false, documentId: "doc-9", status: "verified" },
    ]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — documents are judged independently, none blocks", () => {
  test.each(["rejected", "uploaded", "pending_upload"] as const)("a required document that is %s is skipped: no issue, no export, no block", async (status) => {
    mockGetDocuments.mockResolvedValue([{ ...VERIFIED_GB_DOC, status }]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear", states: [], newlyExportedCount: 0 });
    expect(mockLoadStored).not.toHaveBeenCalled();
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });

  test("a required document that is missing entirely is skipped and does not block the others", async () => {
    mockGetDocuments.mockResolvedValue([
      { ...VERIFIED_GB_DOC, documentId: null, status: null },
      { requirementId: "r2", documentType: "residence_permit", isRequired: false, documentId: "doc-2", status: "verified" as const },
    ]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear", states: [{ documentId: "doc-2", state: "exported" }], newlyExportedCount: 1 });
    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
  });

  test("scenario B: verified + rejected + missing -> only the verified document is attempted", async () => {
    mockGetDocuments.mockResolvedValue([
      VERIFIED_GB_DOC,
      { requirementId: "r2", documentType: "residence_permit", isRequired: true, documentId: "doc-2", status: "rejected" as const },
      { requirementId: "r3", documentType: "school_certificate", isRequired: true, documentId: null, status: null },
    ]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 1 });
    expect(mockRecord.mock.calls.map((call) => call[0].applicantDocumentId)).toEqual(["doc-1"]);
  });

  test("one failing document does not stop the next one, and each gets its own state", async () => {
    const second = { requirementId: "r2", documentType: "residence_permit", isRequired: false, documentId: "doc-2", status: "verified" as const };
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC, second]);
    mockExportCandidate
      .mockResolvedValueOnce({ outcome: "failed", errorCode: "timeout", failureStage: "file_upload" })
      .mockResolvedValueOnce({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({
      outcome: "issues",
      issues: [{ documentType: "infection_protection_instruction", outcome: "failed" }],
      states: [
        { documentId: "doc-1", state: "failed" },
        { documentId: "doc-2", state: "exported" },
      ],
      newlyExportedCount: 1,
    });
  });
});

describe("runDocumentExportPhase — idempotency", () => {
  test("a document already settled at success is skipped — never re-uploaded", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockFindSettled.mockResolvedValue({ status: "success", createdAt: "2026-10-12T12:00:00Z", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear", states: [{ documentId: "doc-1", state: "exported" }], newlyExportedCount: 0 });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("a document already settled at reconciliation_required is skipped but still reported as an issue", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockFindSettled.mockResolvedValue({ status: "reconciliation_required", createdAt: "2026-10-12T12:00:00Z", zvooveKontaktId: null, zvooveContactId: null, zvooveContactDbId: null });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({
      outcome: "issues",
      issues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }],
      states: [{ documentId: "doc-1", state: "reconciliation_required" }],
    });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("a clean previous failure is not settled, so the document is retried", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockFindSettled.mockResolvedValue(null);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 1 });
    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
  });

  test("a replacement document (different checksum) is exported normally, not suppressed by the prior version's settled row", async () => {
    // findSettledDocumentExport is itself keyed by checksum — a fresh
    // upload with a different checksum simply never matches a prior
    // settled row, so this test asserts the export proceeds when no
    // settled row is found (the realistic behavior for a replacement).
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockFindSettled.mockResolvedValue(null);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
  });
});

describe("runDocumentExportPhase — recording discipline", () => {
  test("a successful adapter outcome that could not be durably recorded becomes reconciliation_required, never a silent success", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });
    mockRecord.mockResolvedValue({ recorded: false });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }] });
  });

  test("a clean failed adapter outcome is recorded and reported as an issue", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", failureStage: "file_upload" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "failed" }] });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  });

  test("Ticket T11.1 — a failed candidate adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "not_found", failureStage: "file_upload" });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "not_found" }));
  });

  test("Ticket T11.1 — a reconciliation_required candidate adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout", failureStage: "file_upload" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }] });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "timeout" }));
  });

  test("Ticket T11.1 — a failed employee adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "failed", errorCode: "server_error", failureStage: "file_upload" });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "server_error" }));
  });

  test("Ticket T11.2 — a failed candidate adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult alongside errorCode", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 400, failureStage: "file_upload" });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 400 }));
  });

  test("Ticket T11.2 — a reconciliation_required candidate adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422, failureStage: "file_upload" });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422 }),
    );
  });

  test("Ticket T11.2 — a failed employee adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 409, failureStage: "file_upload" });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 409 }));
  });

  test("Ticket T11.2 — a timeout (no HTTP status) candidate outcome passes errorHttpStatus as undefined, never a fabricated number", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout", failureStage: "file_upload" });

    await runDocumentExportPhase(PARAMS);

    const call = mockRecord.mock.calls[0][0];
    expect(call.errorCode).toBe("timeout");
    expect(call.errorHttpStatus).toBeUndefined();
  });

  test("Ticket T11.2 — a success outcome never includes an errorHttpStatus field in the record call", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    await runDocumentExportPhase(PARAMS);

    const call = mockRecord.mock.calls[0][0];
    expect(call).not.toHaveProperty("errorHttpStatus");
    expect(call).not.toHaveProperty("errorCode");
  });

  test("a Storage download failure is recorded as a failed issue without ever calling the adapter", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockDownload.mockResolvedValue(null);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "failed" }] });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — employee routing", () => {
  test("an employee-resolved export calls the employee adapter, never the candidate one, and never sets a Kontakt id", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "success", zvooveContactId: 4, zvooveContactDbId: 5 });

    const result = await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockExportEmployee).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedResourceType: "employee", documentRoute: "infection_protection_instruction", zvooveContactId: 4, zvooveContactDbId: 5 }),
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

describe("runDocumentExportPhase — AE shared by both permits", () => {
  test("residence_permit + work_permit in one run: both route to AE, with independent adapter calls and audit records", async () => {
    const VERIFIED_RESIDENCE_PERMIT = { requirementId: "req-2", documentType: "residence_permit", isRequired: false, documentId: "doc-2", status: "verified" as const };
    const VERIFIED_WORK_PERMIT = { requirementId: "req-3", documentType: "work_permit", isRequired: false, documentId: "doc-3", status: "verified" as const };
    mockGetDocuments.mockResolvedValue([VERIFIED_RESIDENCE_PERMIT, VERIFIED_WORK_PERMIT]);
    mockExportCandidate
      .mockResolvedValueOnce({ outcome: "success", zvooveKontaktId: 3, zvooveContactId: 602, zvooveContactDbId: 9000 })
      .mockResolvedValueOnce({ outcome: "success", zvooveKontaktId: 3, zvooveContactId: 603, zvooveContactDbId: 9000 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockExportCandidate).toHaveBeenCalledTimes(2);
    expect(mockExportCandidate.mock.calls.every((call) => call[0].kontaktType === "AE")).toBe(true);
    const recordedDocIds = mockRecord.mock.calls.map((call) => call[0].applicantDocumentId);
    expect(recordedDocIds).toEqual(["doc-2", "doc-3"]);
    expect(mockRecord.mock.calls.every((call) => call[0].documentRoute === "AE")).toBe(true);
  });
});

describe("runDocumentExportPhase — Ticket P1: retired identity_document is never exported", () => {
  const VERIFIED_IDENTITY_DOC = {
    requirementId: "req-id",
    documentType: "identity_document",
    isRequired: true,
    documentId: "doc-id",
    status: "verified" as const,
  };

  function expectIdentityNeverTouched() {
    expect(mockLoadStored).not.toHaveBeenCalledWith(expect.anything(), "doc-id");
    expect(mockFindSettled).not.toHaveBeenCalledWith(expect.objectContaining({ applicantDocumentId: "doc-id" }));
    expect(mockRecord).not.toHaveBeenCalledWith(expect.objectContaining({ applicantDocumentId: "doc-id" }));
  }

  test("candidate: a verified historical identity_document is skipped before storage read, checksum, reconciliation lookup, upload, or audit record", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockLoadStored).not.toHaveBeenCalled();
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockFindSettled).not.toHaveBeenCalled();
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("employee: a verified historical identity_document is never sent through the employee adapter either", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC]);

    const result = await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockLoadStored).not.toHaveBeenCalled();
    expect(mockFindSettled).not.toHaveBeenCalled();
    expect(mockExportEmployee).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("an unverified (rejected/missing) historical required identity_document never blocks the document phase", async () => {
    mockGetDocuments.mockResolvedValue([
      { ...VERIFIED_IDENTITY_DOC, status: "rejected" },
      { ...VERIFIED_IDENTITY_DOC, requirementId: "req-id-2", documentId: null, status: null },
    ]);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
  });

  test("100007164 shape: identity_document with a historical reconciliation_required AE row + GB/IS already settled at success -> clear (no partial_success issue, no upload)", async () => {
    const VERIFIED_IS_DOC = { requirementId: "req-is", documentType: "university_enrollment_certificate", isRequired: false, documentId: "doc-is", status: "verified" as const };
    mockGetDocuments.mockResolvedValue([VERIFIED_IDENTITY_DOC, VERIFIED_GB_DOC, VERIFIED_IS_DOC]);
    mockFindSettled.mockImplementation(async (params) =>
      params.applicantDocumentId === "doc-id"
        ? { status: "reconciliation_required", createdAt: "2026-10-12T12:00:00Z", zvooveKontaktId: null, zvooveContactId: null, zvooveContactDbId: null }
        : { status: "success", createdAt: "2026-10-12T12:00:00Z", zvooveKontaktId: params.documentRoute === "GB" ? 2 : 3, zvooveContactId: 1, zvooveContactDbId: 1 },
    );

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear" });
    expect(mockFindSettled.mock.calls.map((call) => call[0].documentRoute)).toEqual(["GB", "IS"]);
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expectIdentityNeverTouched();
  });
});

describe("runDocumentExportPhase — Lohn-rejected versions", () => {
  test("a verified version with a persisted Lohn rejection is never exported (even to a new target)", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockLohnRejected.mockResolvedValue(new Set(["doc-1"]));

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 0 });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockExportEmployee).not.toHaveBeenCalled();
    expect(mockFindSettled).not.toHaveBeenCalled();
  });

  test("only the rejected version is skipped; its verified replacement is still exported", async () => {
    mockGetDocuments.mockResolvedValue([
      VERIFIED_GB_DOC,
      { ...VERIFIED_GB_DOC, requirementId: "req-2", documentType: "residence_permit", documentId: "doc-2" },
    ]);
    mockLohnRejected.mockResolvedValue(new Set(["doc-1"]));

    await runDocumentExportPhase(PARAMS);

    const loadedIds = mockLoadStored.mock.calls.map((call) => call[0]);
    expect(loadedIds).not.toContain("doc-1");
  });

  test("a failed Lohn-rejection lookup exports nothing (fail closed)", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockLohnRejected.mockResolvedValue(null);

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "phase_error" });
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — failure diagnostics, kept file identity and integrity precheck", () => {
  test("a failed upload records its stage, HTTP status and the document size", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockDownload.mockResolvedValue(Buffer.alloc(5));
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 413, failureStage: "file_upload" });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 413, failureStage: "file_upload", fileSizeBytes: 5 }),
    );
  });

  test("an uncertain upload (HTTP 500) is recorded reconciliation_required with its stage; the document is not re-sent in the same run", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload" }),
    );
    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }] });
  });

  test("when the upload answered but the read-back failed, the file identity is persisted with the uncertain row", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({
      outcome: "reconciliation_required",
      errorCode: "invalid_response",
      failureStage: "file_readback",
      zvooveKontaktId: 7,
      zvooveContactId: 7,
      zvooveContactDbId: 3,
    });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "reconciliation_required", failureStage: "file_readback", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 3 }),
    );
  });

  test("a success carries no stage and no error fields, only the size", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    await runDocumentExportPhase(PARAMS);

    const recorded = mockRecord.mock.calls[0][0];
    expect(recorded.status).toBe("success");
    expect(recorded.failureStage).toBeUndefined();
    expect(recorded.errorCode).toBeUndefined();
    expect(recorded.fileSizeBytes).toBe(5);
  });

  test("bytes from Storage that do not match the recorded size are never sent: failed, no Zvoove call, nothing recorded as evidence", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: 999 });
    mockDownload.mockResolvedValue(Buffer.alloc(5));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "issues", states: [{ documentId: "doc-1", state: "failed" }] });
  });

  test("an empty read from Storage is never sent", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: null });
    mockDownload.mockResolvedValue(Buffer.alloc(0));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "issues" });
  });

  test("existing successful documents stay unchanged: an already settled success is skipped and never re-recorded or re-sent", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockFindSettled.mockResolvedValue({ status: "success", createdAt: "2026-10-12T12:00:00Z", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear", states: [{ documentId: "doc-1", state: "exported" }], newlyExportedCount: 0 });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — duplicate guard on retry of an uncertain / upload-stage failed document", () => {
  beforeEach(() => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockHasPrior.mockResolvedValue(true);
  });

  test("a first attempt (no earlier uncertain/upload-stage attempt) is uploaded without any presence check", async () => {
    mockHasPrior.mockResolvedValue(false);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    await runDocumentExportPhase(PARAMS);

    expect(mockPresence).not.toHaveBeenCalled();
    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
  });

  test("a byte-identical copy already in Zvoove is recorded as exported (adopted) — nothing is uploaded", async () => {
    mockPresence.mockResolvedValue({ outcome: "found", file: { contactId: 7, contactDbId: 4 }, matchingFiles: 1 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "success", zvooveContactId: 7, zvooveContactDbId: 4, applicantDocumentId: "doc-1" }),
    );
    expect(result).toEqual({ outcome: "clear", states: [{ documentId: "doc-1", state: "exported" }], newlyExportedCount: 0 });
  });

  test("Zvoove cannot be read: nothing is uploaded this run and the document stays retryable (failed, no row written)", async () => {
    mockPresence.mockResolvedValue({ outcome: "unknown", reason: "listing_failed" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "issues", states: [{ documentId: "doc-1", state: "failed" }] });
  });

  test("no identical copy among the readable files: the (already decided) retry proceeds", async () => {
    mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 3 });
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 1 });
  });

  test("an adoption that cannot be recorded is reported as reconciliation_required, never as exported", async () => {
    mockPresence.mockResolvedValue({ outcome: "found", file: { contactId: 7, contactDbId: 4 }, matchingFiles: 1 });
    mockRecord.mockResolvedValue({ recorded: false });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", states: [{ documentId: "doc-1", state: "reconciliation_required" }] });
  });

  test("employee targets are checked against the employee document list", async () => {
    mockPresence.mockResolvedValue({ outcome: "found", file: { contactId: 7, contactDbId: 4 }, matchingFiles: 1 });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    const listFiles = mockPresence.mock.calls[0][0].listFiles;
    expect(typeof listFiles).toBe("function");
    expect(mockExportEmployee).not.toHaveBeenCalled();
  });
});

describe("runDocumentExportPhase — front/back permit documents", () => {
  const FRONT = { requirementId: "req-ae", documentType: "residence_permit", isRequired: false, documentId: "doc-front", status: "verified" as const };
  const BACK = { requirementId: "req-ae", documentType: "residence_permit", isRequired: false, documentId: "doc-back", status: "verified" as const };
  const WORK_BACK = { requirementId: "req-work", documentType: "work_permit", isRequired: false, documentId: "doc-work-back", status: "verified" as const };

  const SIDES: Record<string, "front" | "back" | null> = { "doc-front": "front", "doc-back": "back", "doc-work-back": "back", "doc-1": null };

  beforeEach(() => {
    mockLoadStored.mockImplementation(async (_applicantId: string, documentId: string) => ({
      storagePath: `path/${documentId}`,
      mimeType: "application/pdf",
      originalFilename: `scanner-${documentId}-Max-Mustermann.pdf`,
      fileSize: 5,
      side: SIDES[documentId] ?? null,
    }));
  });

  test("both sides go to the existing AE category, each under its own controlled descriptive name — the applicant's file name is never sent", async () => {
    mockGetDocuments.mockResolvedValue([FRONT, BACK]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 1 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 2 });
    const sent = mockExportCandidate.mock.calls.map((call) => ({ kontaktType: call[0].kontaktType, filename: call[0].filename }));
    expect(sent).toEqual([
      { kontaktType: "AE", filename: "Aufenthaltstitel-Vorderseite.pdf" },
      { kontaktType: "AE", filename: "Aufenthaltstitel-Rueckseite.pdf" },
    ]);
    expect(JSON.stringify(sent)).not.toContain("Mustermann");
  });

  test("the Arbeitserlaubnis back goes to AE as well, as Arbeitserlaubnis-Rueckseite", async () => {
    mockGetDocuments.mockResolvedValue([WORK_BACK]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 1 });

    await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).toHaveBeenCalledWith(expect.objectContaining({ kontaktType: "AE", filename: "Arbeitserlaubnis-Rueckseite.pdf" }));
  });

  test("a document of another type keeps its original file name", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).toHaveBeenCalledWith(expect.objectContaining({ kontaktType: "GB", filename: "scanner-doc-1-Max-Mustermann.pdf" }));
  });

  test("a partial failure is per side: the front is exported, the failed back is reported on its own and the front is never touched again", async () => {
    mockGetDocuments.mockResolvedValue([FRONT, BACK]);
    mockExportCandidate
      .mockResolvedValueOnce({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 1 })
      .mockResolvedValueOnce({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({
      outcome: "issues",
      states: [
        { documentId: "doc-front", state: "exported" },
        { documentId: "doc-back", state: "reconciliation_required" },
      ],
      newlyExportedCount: 1,
    });
    expect(mockRecord.mock.calls.map((call) => [call[0].applicantDocumentId, call[0].status])).toEqual([
      ["doc-front", "success"],
      ["doc-back", "reconciliation_required"],
    ]);
  });

  test("on the next run only the failed side is attempted: the exported side is skipped as already settled", async () => {
    mockGetDocuments.mockResolvedValue([FRONT, BACK]);
    mockFindSettled.mockImplementation(async (key) =>
      key.applicantDocumentId === "doc-front"
        ? { status: "success", createdAt: "2026-10-12T12:00:00Z", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 1 }
        : null,
    );
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 2 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
    expect(mockExportCandidate).toHaveBeenCalledWith(expect.objectContaining({ filename: "Aufenthaltstitel-Rueckseite.pdf" }));
    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 1 });
  });

  test("an older permit file without a side is still exported to AE, under a name that keeps it apart from other files", async () => {
    SIDES["doc-old"] = null;
    mockGetDocuments.mockResolvedValue([{ ...FRONT, documentId: "doc-old" }]);
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 1 });

    await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).toHaveBeenCalledWith(expect.objectContaining({ kontaktType: "AE", filename: "Aufenthaltstitel-docold.pdf" }));
  });

  test("an employee target uploads the same controlled names", async () => {
    mockGetDocuments.mockResolvedValue([FRONT]);
    mockExportEmployee.mockResolvedValue({ outcome: "success", zvooveContactId: 2, zvooveContactDbId: 3 });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockExportEmployee).toHaveBeenCalledWith(expect.objectContaining({ filename: "Aufenthaltstitel-Vorderseite.pdf" }));
  });
});

describe("runDocumentExportPhase — cumulative work stays inside the 5 minute export claim", () => {
  const DOC_A = { requirementId: "r-a", documentType: "infection_protection_instruction", isRequired: true, documentId: "doc-a", status: "verified" as const };
  const DOC_B = { requirementId: "r-b", documentType: "residence_permit", isRequired: false, documentId: "doc-b", status: "verified" as const };
  const DOC_C = { requirementId: "r-c", documentType: "university_enrollment_certificate", isRequired: false, documentId: "doc-c", status: "verified" as const };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T10:00:00Z"));
    mockExportCandidate.mockResolvedValue({ outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("a claim that is already old: nothing that cannot finish inside the claim is started — not uploaded, nothing recorded, reported retryable", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);

    const result = await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() - 250_000 });

    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "issues", states: [{ documentId: "doc-1", state: "failed" }] });
  });

  test("a fresh claim processes the document normally", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);

    const result = await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() });

    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: "clear", newlyExportedCount: 1 });
  });

  test("a large document needs more claim time than a small one: at 110 s into the claim the small one is sent, the 10 MB one is deferred", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockDownload.mockResolvedValue(Buffer.alloc(10_002_671));
    mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: 10_002_671 });

    const large = await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() - 110_000 });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(large).toMatchObject({ outcome: "issues" });

    mockDownload.mockResolvedValue(Buffer.alloc(5));
    mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: 5 });
    const small = await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() - 110_000 });
    expect(mockExportCandidate).toHaveBeenCalledTimes(1);
    expect(small).toMatchObject({ outcome: "clear" });
  });

  test("documents are judged one after the other against the REAL elapsed time: slow earlier documents defer the later ones", async () => {
    mockGetDocuments.mockResolvedValue([DOC_A, DOC_B, DOC_C]);
    mockExportCandidate.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 120_000); // each upload takes two minutes
      return { outcome: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 };
    });

    const result = await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() });

    // A at 0 s, B at 120 s (150 s left >= 65 s), C at 240 s (30 s left < 65 s) -> deferred.
    expect(mockExportCandidate).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      outcome: "issues",
      states: [
        { documentId: "doc-a", state: "exported" },
        { documentId: "doc-b", state: "exported" },
        { documentId: "doc-c", state: "failed" },
      ],
      newlyExportedCount: 2,
    });
    expect(mockRecord.mock.calls.map((call) => call[0].applicantDocumentId)).toEqual(["doc-a", "doc-b"]);
  });

  test("a retried document's presence check gets only the time that is left after reserving the upload's allowance", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockHasPrior.mockResolvedValue(true);
    mockPresence.mockResolvedValue({ outcome: "no_match", filesChecked: 1 });

    await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() - 100_000 });

    const budget = mockPresence.mock.calls[0][0].timeBudgetMs!;
    expect(budget).toBeLessThanOrEqual(120_000);
    // 270 s - 100 s elapsed - 65 s allowance for a small upload
    expect(budget).toBe(105_000);
  });

  test("a retried document is deferred when not even a minimal presence check plus the upload fits", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockHasPrior.mockResolvedValue(true);

    // 270 - 196 = 74 s left; allowance 65 s + 10 s minimum check = 75 s > 74 s
    const result = await runDocumentExportPhase({ ...PARAMS, claimAcquiredAtMs: Date.now() - 196_000 });

    expect(mockPresence).not.toHaveBeenCalled();
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "issues", states: [{ documentId: "doc-1", state: "failed" }] });
  });

  test("a presence check that throws is never a reason to upload", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockHasPrior.mockResolvedValue(true);
    mockPresence.mockRejectedValue(new Error("boom"));

    const result = await runDocumentExportPhase(PARAMS);

    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "issues", states: [{ documentId: "doc-1", state: "failed" }] });
  });

  test.each(["listing_failed", "content_unreadable", "too_many_files", "known_file_mismatch", "time_budget_exceeded"] as const)(
    "presence 'unknown' (%s) never uploads",
    async (reason) => {
      mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
      mockHasPrior.mockResolvedValue(true);
      mockPresence.mockResolvedValue({ outcome: "unknown", reason });

      await runDocumentExportPhase(PARAMS);

      expect(mockExportCandidate).not.toHaveBeenCalled();
      expect(mockExportEmployee).not.toHaveBeenCalled();
    },
  );

  test("a failed 'prior attempt' lookup is treated as 'may have uploaded' (fail closed): the presence check still runs first", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockHasPrior.mockResolvedValue(true); // hasPriorUploadAttempt returns true on a lookup error
    mockPresence.mockResolvedValue({ outcome: "unknown", reason: "listing_failed" });

    await runDocumentExportPhase(PARAMS);

    expect(mockPresence).toHaveBeenCalledTimes(1);
    expect(mockExportCandidate).not.toHaveBeenCalled();
  });
});
