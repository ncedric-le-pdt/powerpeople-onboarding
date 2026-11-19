import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { attestDocumentAbsent, reconcileUncertainDocumentExport } from "@/lib/zvoove/outbound/document-reconciliation-service";
import { combinedEvidenceChecksum, combinePermitFilesToPdf } from "@/lib/zvoove/outbound/combined-permit-pdf";
import { acquireExportClaim, finalizeExportAttempt, reconcileExportLink } from "@/lib/zvoove/outbound/export-claim-rpc";
import { resolvePersonalnummerIdentityCore } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { downloadDocumentBytes, loadStoredDocument } from "@/lib/zvoove/outbound/document-bytes";
import {
  findSettledDocumentExport,
  getApplicantDocumentsForExport,
  getLohnRejectedDocumentIds,
  resolveDocumentExportByEvidence,
} from "@/lib/zvoove/outbound/document-export-rpc";
import { optimizeSingleFileForExport } from "@/lib/zvoove/outbound/export-optimize";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart, zvoovePut } from "@/lib/zvoove/http-client";
import { registerIdentityReadFailure, buildIdentityReadDiagnostic } from "@/lib/zvoove/outbound/identity-read-diagnostic";

vi.mock("@/lib/zvoove/outbound/combined-permit-pdf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/combined-permit-pdf")>()),
  combinePermitFilesToPdf: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/export-claim-rpc", () => ({
  acquireExportClaim: vi.fn(),
  finalizeExportAttempt: vi.fn(),
  reconcileExportLink: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/personalnummer-identity-resolver", () => ({ resolvePersonalnummerIdentityCore: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-bytes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/document-bytes")>()),
  downloadDocumentBytes: vi.fn(),
  loadStoredDocument: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/document-export-rpc", () => ({
  findSettledDocumentExport: vi.fn(),
  getApplicantDocumentsForExport: vi.fn(),
  getLohnRejectedDocumentIds: vi.fn(),
  resolveDocumentExportByEvidence: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/export-optimize", () => ({ optimizeSingleFileForExport: vi.fn() }));
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: vi.fn(),
  zvooveGetBinary: vi.fn(),
  zvoovePostJson: vi.fn(),
  zvoovePostMultipart: vi.fn(),
  zvoovePut: vi.fn(),
}));

const mockAcquire = vi.mocked(acquireExportClaim);
const mockFinalize = vi.mocked(finalizeExportAttempt);
const mockReconcileLink = vi.mocked(reconcileExportLink);
const mockIdentity = vi.mocked(resolvePersonalnummerIdentityCore);
const mockLoadStored = vi.mocked(loadStoredDocument);
const mockDownload = vi.mocked(downloadDocumentBytes);
const mockFindSettled = vi.mocked(findSettledDocumentExport);
const mockDocuments = vi.mocked(getApplicantDocumentsForExport);
const mockLohnRejected = vi.mocked(getLohnRejectedDocumentIds);
const mockResolve = vi.mocked(resolveDocumentExportByEvidence);
const mockGet = vi.mocked(zvooveGet);
const mockGetBinary = vi.mocked(zvooveGetBinary);

const DOC = Buffer.from("synthetic-residence-permit");
const SHA = createHash("sha256").update(DOC).digest("hex");
const ARGS = { applicantId: "app-1", documentId: "doc-1", officeBranch: "Mannheim", officeUserId: "user-1", note: "Zvoove-Mitarbeiter hat Datei geprüft" };

const CLAIM = {
  claimToken: "claim-1",
  attemptId: "att-1",
  applicantId: "app-1",
  personalnummer: "PN",
  resourceType: "candidate" as const,
  zvooveResourceId: "100007136",
  zvooveOfficeId: 1,
  branch: "Mannheim",
  personalnummerSource: "candidate_id" as const,
};

function remoteFiles(files: Record<number, Buffer | null>) {
  mockGet.mockResolvedValue({ success: true, data: Object.keys(files).map((id) => ({ contactId: 7, contactDbId: Number(id) })) });
  mockGetBinary.mockImplementation(async (path: string) => {
    const id = Number(/documents\/\d+\/(\d+)\/content/.exec(path)![1]);
    const bytes = files[id];
    return bytes ? { success: true, data: bytes } : { success: false, error: { code: "timeout" } };
  });
}

function uncertainRow(over: Partial<NonNullable<Awaited<ReturnType<typeof findSettledDocumentExport>>>> = {}) {
  return { status: "reconciliation_required" as const, createdAt: "2026-10-12T12:25:05Z", zvooveKontaktId: null, zvooveContactId: null, zvooveContactDbId: null, ...over };
}

beforeEach(() => {
  vi.resetAllMocks();
  mockAcquire.mockResolvedValue({ outcome: "acquired", claim: CLAIM });
  mockFinalize.mockResolvedValue({ finalized: true });
  mockReconcileLink.mockResolvedValue({ reconciled: true });
  mockIdentity.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "100007136", changed: false });
  mockDocuments.mockResolvedValue([
    { requirementId: "r1", documentType: "residence_permit", isRequired: true, documentId: "doc-1", status: "verified" },
  ]);
  mockLohnRejected.mockResolvedValue(new Set());
  mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: DOC.length });
  mockDownload.mockResolvedValue(DOC);
  mockFindSettled.mockResolvedValue(uncertainRow());
  mockResolve.mockResolvedValue({ resolved: true, resolution: "released" });
});

function neverWritesToZvoove() {
  expect(vi.mocked(zvoovePostMultipart)).not.toHaveBeenCalled();
  expect(vi.mocked(zvoovePostJson)).not.toHaveBeenCalled();
  expect(vi.mocked(zvoovePut)).not.toHaveBeenCalled();
}

describe("reconcileUncertainDocumentExport — evidence decides", () => {
  test("the file already exists in Zvoove: the row is adopted as exported, nothing is uploaded", async () => {
    remoteFiles({ 1: Buffer.from("other"), 2: DOC });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    const result = await reconcileUncertainDocumentExport(ARGS);

    expect(result).toEqual({ status: "adopted_existing", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "adopted_existing",
        zvooveContactId: 7,
        zvooveContactDbId: 2,
        applicantDocumentId: "doc-1",
        sha256Checksum: SHA,
        resolvedBy: "user-1",
        documentRoute: "AE",
        claimToken: "claim-1",
      }),
    );
    neverWritesToZvoove();
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "success", attemptedFields: [] }));
  });

  test("SEARCH never concludes absence: no identical file in a fully read list changes NOTHING (no_match_found, no resolve call)", async () => {
    remoteFiles({ 1: Buffer.from("other") });

    const result = await reconcileUncertainDocumentExport(ARGS);

    expect(result).toEqual({ status: "no_match_found" });
    expect(mockResolve).not.toHaveBeenCalled();
    neverWritesToZvoove();
  });

  test("SEARCH on an empty Zvoove file list likewise changes nothing", async () => {
    remoteFiles({});
    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "no_match_found" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("the audit note of an adoption carries Office's reason AND the evidence", async () => {
    remoteFiles({ 1: DOC });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    await reconcileUncertainDocumentExport(ARGS);

    const note = mockResolve.mock.calls[0][0].note;
    expect(note).toContain("Zvoove-Mitarbeiter hat Datei geprüft");
    expect(note).toContain("identische Datei gefunden");
  });
});

describe("reconcileUncertainDocumentExport — a file above the zvoove limit", () => {
  test("the optimized copy that was sent is the one looked for; the key stays the stored file's hash", async () => {
    const original = Buffer.alloc(9_900_001, 1);
    const sent = Buffer.from("optimized-copy");
    mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: original.length });
    mockDownload.mockResolvedValue(original);
    vi.mocked(optimizeSingleFileForExport).mockResolvedValue({ bytes: sent, mimeType: "application/pdf" });
    remoteFiles({ 2: sent });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    const result = await reconcileUncertainDocumentExport(ARGS);

    expect(result).toEqual({ status: "adopted_existing", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({ sha256Checksum: createHash("sha256").update(original).digest("hex"), zvooveContactDbId: 2 }),
    );
    neverWritesToZvoove();
  });

  test("when no copy within the limit can be produced the check is incomplete and nothing changes", async () => {
    mockLoadStored.mockResolvedValue({ storagePath: "p", mimeType: "application/pdf", originalFilename: "x.pdf", fileSize: 9_900_001 });
    mockDownload.mockResolvedValue(Buffer.alloc(9_900_001, 1));
    vi.mocked(optimizeSingleFileForExport).mockResolvedValue(null);

    const result = await reconcileUncertainDocumentExport(ARGS);

    expect(result).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
  });
});

describe("attestDocumentAbsent — a human attestation, never an inference", () => {
  test("no copy found: the document is released on Office's attestation, recorded as attested_absent with the reason", async () => {
    remoteFiles({ 1: Buffer.from("other") });

    const result = await attestDocumentAbsent(ARGS);

    expect(result).toEqual({ status: "released", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "attested_absent", resolvedBy: "user-1", claimToken: "claim-1" }));
    const note = mockResolve.mock.calls[0][0].note;
    expect(note).toContain("Office bestätigt: Datei in zvoove nicht vorhanden");
    expect(note).toContain("Zvoove-Mitarbeiter hat Datei geprüft");
    expect(note).toContain("die Liste gilt nicht als vollständig");
    neverWritesToZvoove();
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
  });

  test("the attestation does not depend on Zvoove being readable (listing failure still releases)", async () => {
    mockGet.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });

    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "released", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "attested_absent" }));
  });

  test("evidence beats the attestation: if the file IS in Zvoove, the document is adopted instead, never released", async () => {
    remoteFiles({ 1: DOC });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "adopted_existing", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledTimes(1);
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "adopted_existing" }));
  });

  test("a row that names a Zvoove file (content mismatch) can never be released as missing", async () => {
    mockFindSettled.mockResolvedValue(uncertainRow({ zvooveContactId: 7, zvooveContactDbId: 9 }));
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("different") });

    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "not_releasable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("the database refuses a too recent row: nothing is released", async () => {
    remoteFiles({});
    mockResolve.mockResolvedValue({ resolved: false, reason: "too_recent" });

    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "too_recent" });
  });

  test("works for employee targets too (the attestation is human evidence, not list-based)", async () => {
    mockAcquire.mockResolvedValue({ outcome: "acquired", claim: { ...CLAIM, resourceType: "employee" } });
    mockIdentity.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "400000009", changed: false });
    mockGet.mockResolvedValue({ success: true, data: { data: [] } });

    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "released", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ resolvedResourceType: "employee", outcome: "attested_absent" }));
  });

  test("shares the eligibility rules: a transferred (success) document cannot be attested", async () => {
    mockFindSettled.mockResolvedValue({ ...uncertainRow(), status: "success" });
    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "not_reconcilable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("a blank reason is refused before the claim", async () => {
    expect(await attestDocumentAbsent({ ...ARGS, note: " " })).toEqual({ status: "failed", errorCode: "unexpected_error" });
    expect(mockAcquire).not.toHaveBeenCalled();
  });

  test("another branch / unknown applicant: claim denied, nothing read or changed", async () => {
    mockAcquire.mockResolvedValue({ outcome: "denied", errorCode: "export_not_available" });
    expect(await attestDocumentAbsent(ARGS)).toEqual({ status: "claim_denied", errorCode: "export_not_available" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockResolve).not.toHaveBeenCalled();
  });
});

describe("reconcileUncertainDocumentExport — anything unclear changes nothing (failed recovery never corrupts state)", () => {
  test("Zvoove file list unreadable -> unclear, the resolve RPC is never called", async () => {
    mockGet.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });

    const result = await reconcileUncertainDocumentExport(ARGS);

    expect(result).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    neverWritesToZvoove();
  });

  test("one remote file unreadable and no match -> unclear, never released", async () => {
    remoteFiles({ 1: Buffer.from("other"), 2: null });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("the stored document cannot be read back from Storage -> unclear, Zvoove never queried", async () => {
    mockDownload.mockResolvedValue(null);

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("Storage bytes that do not match the recorded size are never used as evidence", async () => {
    mockDownload.mockResolvedValue(Buffer.from("truncated"));

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("the database rejects the resolution -> unclear/recording_failed, the attempt is finalized as failed", async () => {
    remoteFiles({ 1: DOC });
    mockResolve.mockResolvedValue({ resolved: false, reason: "rejected" });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "unclear", reason: "recording_failed" });
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  });

  test("an unexpected exception still releases the claim and reports failure", async () => {
    mockIdentity.mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "failed", errorCode: "unexpected_error" });
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_error" }));
  });
});

describe("reconcileUncertainDocumentExport — what is eligible", () => {
  test("a row that is not reconciliation_required (already exported) is not reconcilable; Zvoove is not queried", async () => {
    mockFindSettled.mockResolvedValue({ ...uncertainRow(), status: "success" });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "not_reconcilable" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("no settled row at all -> not reconcilable", async () => {
    mockFindSettled.mockResolvedValue(null);
    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "not_reconcilable" });
  });

  test.each(["uploaded", "rejected"] as const)("a document that is %s is not reconcilable", async (status) => {
    mockDocuments.mockResolvedValue([{ requirementId: "r1", documentType: "residence_permit", isRequired: true, documentId: "doc-1", status }]);
    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "not_reconcilable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("a document Lohn rejected is not reconcilable", async () => {
    mockLohnRejected.mockResolvedValue(new Set(["doc-1"]));
    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "not_reconcilable" });
  });

  test("a document id that is not the applicant's current document is not reconcilable", async () => {
    expect(await reconcileUncertainDocumentExport({ ...ARGS, documentId: "someone-elses-doc" })).toEqual({ status: "not_reconcilable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("a recorded file identity is verified directly (no listing) and adopts only on identical bytes", async () => {
    mockFindSettled.mockResolvedValue(uncertainRow({ zvooveContactId: 7, zvooveContactDbId: 9 }));
    mockGetBinary.mockResolvedValue({ success: true, data: DOC });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    const result = await reconcileUncertainDocumentExport(ARGS);

    expect(result).toEqual({ status: "adopted_existing", documentId: "doc-1" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "adopted_existing", zvooveContactDbId: 9 }));
  });

  test("a recorded file identity whose bytes differ is never released as absent", async () => {
    mockFindSettled.mockResolvedValue(uncertainRow({ zvooveContactId: 7, zvooveContactDbId: 9 }));
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("different") });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
  });
});

describe("reconcileUncertainDocumentExport — employee targets", () => {
  function employeeTarget() {
    mockAcquire.mockResolvedValue({ outcome: "acquired", claim: { ...CLAIM, resourceType: "employee" } });
    mockIdentity.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "400000009", changed: false });
  }

  test("a match on the employee's documents is adopted (route is the PP document type)", async () => {
    employeeTarget();
    mockGet.mockResolvedValue({
      success: true,
      data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 1 }, data: [{ contactId: 7, contactDbId: 2 }] },
    });
    mockGetBinary.mockResolvedValue({ success: true, data: DOC });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "adopted_existing", documentId: "doc-1" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ resolvedResourceType: "employee", documentRoute: "residence_permit" }));
  });

  test("no match on the (paged) employee list changes nothing", async () => {
    employeeTarget();
    mockGet.mockResolvedValue({
      success: true,
      data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 1 }, data: [{ contactId: 7, contactDbId: 2 }] },
    });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("other") });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "no_match_found" });
    expect(mockResolve).not.toHaveBeenCalled();
  });
});

describe("reconcileUncertainDocumentExport — authorization and concurrency", () => {
  test("claim denied (wrong branch / not exported / unknown) -> nothing is read or changed", async () => {
    mockAcquire.mockResolvedValue({ outcome: "denied", errorCode: "export_not_available" });

    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "claim_denied", errorCode: "export_not_available" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
  });

  test("a concurrent export holds the claim -> concurrent_export, nothing changes", async () => {
    mockAcquire.mockResolvedValue({ outcome: "concurrent_export" });
    expect(await reconcileUncertainDocumentExport(ARGS)).toEqual({ status: "concurrent_export" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("the claim is a documents_only claim for the verified session user and branch", async () => {
    remoteFiles({ 1: DOC });
    await reconcileUncertainDocumentExport(ARGS);
    expect(mockAcquire).toHaveBeenCalledWith("app-1", "Mannheim", "user-1", "documents_only");
  });

  test("a blank note is refused before the claim is even acquired", async () => {
    expect(await reconcileUncertainDocumentExport({ ...ARGS, note: "   " })).toEqual({ status: "failed", errorCode: "unexpected_error" });
    expect(mockAcquire).not.toHaveBeenCalled();
  });
});

describe("reconcileUncertainDocumentExport — a combined front + back PDF", () => {
  const FRONT_BYTES = Buffer.from("front-scan");
  const BACK_BYTES = Buffer.from("back-scan");
  const COMBINED = Buffer.from("combined-pdf-bytes");
  const sha = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
  const EVIDENCE_KEY = combinedEvidenceChecksum(sha(FRONT_BYTES), sha(BACK_BYTES));
  const bytesOf: Record<string, Buffer> = { "doc-front": FRONT_BYTES, "doc-back": BACK_BYTES };

  beforeEach(() => {
    mockDocuments.mockResolvedValue([
      { requirementId: "r1", documentType: "residence_permit", isRequired: true, documentId: "doc-front", status: "verified", side: "front" },
      { requirementId: "r1", documentType: "residence_permit", isRequired: true, documentId: "doc-back", status: "verified", side: "back" },
    ]);
    mockLoadStored.mockImplementation(async (_applicant: string, documentId: string) => ({
      storagePath: documentId,
      mimeType: "application/pdf",
      originalFilename: "x.pdf",
      fileSize: bytesOf[documentId].length,
    }));
    mockDownload.mockImplementation(async (path: string) => bytesOf[path]);
    vi.mocked(combinePermitFilesToPdf).mockResolvedValue(COMBINED);
    mockFindSettled.mockImplementation(async (key) => (key.applicantDocumentId === "doc-front" && key.sha256Checksum === EVIDENCE_KEY ? uncertainRow() : null));
  });

  test.each(["doc-front", "doc-back"])("recovery started from %s settles the pair's row, anchored on the front with the combined key", async (documentId) => {
    remoteFiles({ 2: COMBINED });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    const result = await reconcileUncertainDocumentExport({ ...ARGS, documentId });

    expect(result).toEqual({ status: "adopted_existing", documentId });
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({ applicantDocumentId: "doc-front", sha256Checksum: EVIDENCE_KEY, documentRoute: "AE", outcome: "adopted_existing" }),
    );
    neverWritesToZvoove();
  });

  test("the copy in Zvoove is searched by the bytes of the COMBINED PDF, not by either side's bytes", async () => {
    // the front file alone is in Zvoove: that is not the combined upload
    remoteFiles({ 1: FRONT_BYTES });

    const result = await reconcileUncertainDocumentExport({ ...ARGS, documentId: "doc-front" });

    expect(result).toEqual({ status: "no_match_found" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("an attestation releases the combined row for a retry (still never uploads by itself)", async () => {
    remoteFiles({});

    const result = await attestDocumentAbsent({ ...ARGS, documentId: "doc-back" });

    expect(result).toEqual({ status: "released", documentId: "doc-back" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "attested_absent", applicantDocumentId: "doc-front", sha256Checksum: EVIDENCE_KEY }));
    neverWritesToZvoove();
  });

  test("a pair that is no longer complete (the back is not verified) is not reconcilable", async () => {
    mockDocuments.mockResolvedValue([
      { requirementId: "r1", documentType: "residence_permit", isRequired: true, documentId: "doc-front", status: "verified", side: "front" },
      { requirementId: "r1", documentType: "residence_permit", isRequired: true, documentId: "doc-back", status: "uploaded", side: "back" },
    ]);

    const result = await reconcileUncertainDocumentExport({ ...ARGS, documentId: "doc-front" });

    expect(result).toEqual({ status: "not_reconcilable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("a replaced side means the old uncertain row no longer matches: nothing is settled", async () => {
    bytesOf["doc-back"] = Buffer.from("a different back scan");
    try {
      const result = await reconcileUncertainDocumentExport({ ...ARGS, documentId: "doc-front" });
      expect(result).toEqual({ status: "not_reconcilable" });
      expect(mockResolve).not.toHaveBeenCalled();
    } finally {
      bytesOf["doc-back"] = BACK_BYTES;
    }
  });

  test("a side that cannot be merged is unclear, Zvoove is never queried", async () => {
    vi.mocked(combinePermitFilesToPdf).mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await reconcileUncertainDocumentExport({ ...ARGS, documentId: "doc-front" });

    expect(result).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockGet).not.toHaveBeenCalled();
  });

  test("an uncertain single upload from before combined PDFs existed is still recoverable on its own", async () => {
    mockFindSettled.mockImplementation(async (key) => (key.applicantDocumentId === "doc-back" && key.sha256Checksum === sha(BACK_BYTES) ? uncertainRow() : null));
    remoteFiles({ 3: BACK_BYTES });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    const result = await reconcileUncertainDocumentExport({ ...ARGS, documentId: "doc-back" });

    expect(result).toEqual({ status: "adopted_existing", documentId: "doc-back" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ applicantDocumentId: "doc-back", sha256Checksum: sha(BACK_BYTES) }));
  });
});

describe("identity read failure diagnostics (caller boundary)", () => {
  test("logs one zvoove_identity_read_failed event with the attempt id; the outcome is unchanged", async () => {
    const attemptId = "44444444-4444-4444-4444-444444444444";
    mockAcquire.mockResolvedValue({ outcome: "acquired", claim: { ...CLAIM, attemptId } });
    const failure = { resolved: false as const, errorCode: "zvoove_read_failed" as const };
    registerIdentityReadFailure(failure, buildIdentityReadDiagnostic("candidate_get", "primary", { code: "server_error", status: 500 }));
    mockIdentity.mockResolvedValue(failure as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = await reconcileUncertainDocumentExport(ARGS);

      const events = errorSpy.mock.calls.filter((c) => c[0] === "zvoove_identity_read_failed");
      expect(events).toHaveLength(1);
      expect(events[0][1]).toEqual({
        operation: "candidate_get",
        stage: "primary",
        code: "server_error",
        httpStatus: 500,
        timedOut: false,
        networkError: false,
        responseFailure: null,
        durationMs: null,
        timeoutMs: null,
        retryAfterSec: null,
        traceId: null,
        schemaIssues: [],
        correlationId: attemptId,
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(CLAIM.claimToken);
      expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "zvoove_read_failed" }));
      expect(result).toEqual({ status: "failed", errorCode: "zvoove_read_failed" });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
