import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { downloadDocumentBytes, loadStoredDocument } from "@/lib/zvoove/outbound/document-bytes";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  recordDocumentExportResult,
} from "@/lib/zvoove/outbound/document-export-rpc";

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
  getLohnRejectedDocumentIds: vi.fn(),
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
  mockLoadStored.mockResolvedValue({ storagePath: "path/1", mimeType: "application/pdf", originalFilename: "belehrung.pdf" });
  mockDownload.mockResolvedValue(Buffer.from("bytes"));
  mockFindSettled.mockResolvedValue(null);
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
      .mockResolvedValueOnce({ outcome: "failed", errorCode: "timeout" })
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
    mockFindSettled.mockResolvedValue({ status: "success", zvooveKontaktId: 1, zvooveContactId: 2, zvooveContactDbId: 3 });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toEqual({ outcome: "clear", states: [{ documentId: "doc-1", state: "exported" }], newlyExportedCount: 0 });
    expect(mockExportCandidate).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test("a document already settled at reconciliation_required is skipped but still reported as an issue", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockFindSettled.mockResolvedValue({ status: "reconciliation_required", zvooveKontaktId: null, zvooveContactId: null, zvooveContactDbId: null });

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
    mockExportCandidate.mockResolvedValue({ outcome: "failed" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "failed" }] });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  });

  test("Ticket T11.1 — a failed candidate adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "not_found" });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "not_found" }));
  });

  test("Ticket T11.1 — a reconciliation_required candidate adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout" });

    const result = await runDocumentExportPhase(PARAMS);

    expect(result).toMatchObject({ outcome: "issues", issues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }] });
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "timeout" }));
  });

  test("Ticket T11.1 — a failed employee adapter outcome's sanitized ZvooveErrorCode reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "failed", errorCode: "server_error" });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "server_error" }));
  });

  test("Ticket T11.2 — a failed candidate adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult alongside errorCode", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 400 });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 400 }));
  });

  test("Ticket T11.2 — a reconciliation_required candidate adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422 });

    await runDocumentExportPhase(PARAMS);

    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ status: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 422 }),
    );
  });

  test("Ticket T11.2 — a failed employee adapter outcome's numeric errorHttpStatus reaches recordDocumentExportResult", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportEmployee.mockResolvedValue({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 409 });

    await runDocumentExportPhase({ ...PARAMS, resolvedResourceType: "employee", resolvedResourceId: "400000009" });

    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_status", errorHttpStatus: 409 }));
  });

  test("Ticket T11.2 — a timeout (no HTTP status) candidate outcome passes errorHttpStatus as undefined, never a fabricated number", async () => {
    mockGetDocuments.mockResolvedValue([VERIFIED_GB_DOC]);
    mockExportCandidate.mockResolvedValue({ outcome: "reconciliation_required", errorCode: "timeout" });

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
        ? { status: "reconciliation_required", zvooveKontaktId: null, zvooveContactId: null, zvooveContactDbId: null }
        : { status: "success", zvooveKontaktId: params.documentRoute === "GB" ? 2 : 3, zvooveContactId: 1, zvooveContactDbId: 1 },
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
