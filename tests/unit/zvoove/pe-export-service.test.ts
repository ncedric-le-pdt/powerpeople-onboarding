import { beforeEach, describe, expect, test, vi } from "vitest";
import { buildPeUploadFields, peRequestFingerprint, runBelehrungPeExport } from "@/lib/zvoove/outbound/pe-export-service";

vi.mock("server-only", () => ({}));

const rpc = {
  enqueuePeExports: vi.fn(),
  sweepStalePeExports: vi.fn(),
  listClaimablePeExports: vi.fn(),
  listReconciliationPeExports: vi.fn(),
  getPePolicy: vi.fn(),
  noteBlockPeExport: vi.fn(),
  claimPeExport: vi.fn(),
  finalizePeExport: vi.fn(),
  failPeExport: vi.fn(),
};
vi.mock("@/lib/zvoove/outbound/pe-export-rpc", () => ({
  enqueuePeExports: (...a: unknown[]) => rpc.enqueuePeExports(...a),
  sweepStalePeExports: (...a: unknown[]) => rpc.sweepStalePeExports(...a),
  listClaimablePeExports: (...a: unknown[]) => rpc.listClaimablePeExports(...a),
  listReconciliationPeExports: (...a: unknown[]) => rpc.listReconciliationPeExports(...a),
  getPePolicy: (...a: unknown[]) => rpc.getPePolicy(...a),
  noteBlockPeExport: (...a: unknown[]) => rpc.noteBlockPeExport(...a),
  claimPeExport: (...a: unknown[]) => rpc.claimPeExport(...a),
  finalizePeExport: (...a: unknown[]) => rpc.finalizePeExport(...a),
  failPeExport: (...a: unknown[]) => rpc.failPeExport(...a),
}));

const getLink = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-export-rpc", () => ({ getApplicantZvooveLink: (...a: unknown[]) => getLink(...a) }));

const resolveResource = vi.fn();
vi.mock("@/lib/zvoove/resource-resolver", () => ({ resolveZvooveResource: (...a: unknown[]) => resolveResource(...a) }));

const identityCore = vi.fn();
vi.mock("@/lib/zvoove/outbound/full-fetch", () => ({ getZvooveEmployeeIdentityCore: (...a: unknown[]) => identityCore(...a) }));

const getRef = vi.fn();
const checkIdentity = vi.fn();
const loadBytes = vi.fn();
vi.mock("@/lib/belehrungen/completion/export-interface", () => ({
  getCompletionExportRef: (...a: unknown[]) => getRef(...a),
  checkCompletionIdentity: (...a: unknown[]) => checkIdentity(...a),
  loadVerifiedCompletionBytes: (...a: unknown[]) => loadBytes(...a),
}));

const listEntries = vi.fn();
vi.mock("@/lib/zvoove/outbound/employee-document-list", () => ({ readAllEmployeeDocumentEntries: (...a: unknown[]) => listEntries(...a) }));

const readback = vi.fn();
vi.mock("@/lib/zvoove/outbound/document-readback", () => ({ readbackMatches: (...a: unknown[]) => readback(...a) }));

const upload = vi.fn();
vi.mock("@/lib/zvoove/outbound/employee-document-adapter", () => ({ exportDocumentToEmployee: (...a: unknown[]) => upload(...a) }));

const SHA = "a".repeat(64);
const FILENAME = `Belehrungsnachweis_2026-11-18_${SHA.slice(0, 8)}.pdf`;
const ROW = { id: "exp-1", documentId: "doc-1", applicantId: "app-1", status: "pending", attempts: 0, zvooveEmployeeId: null, categoryId: null, pdfSha256: null, byteSize: null, zvooveContactId: null, zvooveContactDbId: null };
const REF = {
  documentId: "doc-1",
  submissionId: "sub-1",
  applicantId: "app-1",
  status: "finalized",
  submittedAt: "2026-11-18T10:00:00Z",
  generatedAt: "2026-11-18T10:01:00Z",
  pdfSha256: SHA,
  byteSize: 1234,
  generatorVersion: "belehrung-completion-pdf/1",
  identityBasis: "recorded",
  personalnummerSource: "candidate_id",
  identityState: "match",
  exportFilename: FILENAME,
};
const BYTES = { status: "ok", bytes: Buffer.from("pdf"), sha256: SHA, byteSize: 1234 };

beforeEach(() => {
  vi.stubEnv("BELEHRUNGEN_PE_EXPORT_ENABLED", "true");
  Object.values(rpc).forEach((m) => m.mockReset());
  [getLink, resolveResource, identityCore, getRef, checkIdentity, loadBytes, listEntries, readback, upload].forEach((m) => m.mockReset());
  rpc.getPePolicy.mockResolvedValue({ cutoffAt: "2026-11-20T00:00:00Z", categoryId: "PERS" });
  rpc.enqueuePeExports.mockResolvedValue(1);
  rpc.sweepStalePeExports.mockResolvedValue(0);
  rpc.listClaimablePeExports.mockResolvedValue([ROW]);
  rpc.listReconciliationPeExports.mockResolvedValue([]);
  rpc.claimPeExport.mockResolvedValue({ claimToken: "tok" });
  rpc.finalizePeExport.mockResolvedValue(true);
  rpc.failPeExport.mockResolvedValue(true);
  getLink.mockResolvedValue({ resourceType: "employee", resourceId: "100006887" });
  identityCore.mockResolvedValue({ success: true, identity: { id: 100006887, externalPayrollEmployeeNumber: null } });
  getRef.mockResolvedValue(REF);
  checkIdentity.mockResolvedValue("match");
  loadBytes.mockResolvedValue(BYTES);
  listEntries.mockResolvedValue({ ok: true, data: [] });
  upload.mockResolvedValue({ outcome: "success", zvooveContactId: 7, zvooveContactDbId: 8 });
});

describe("gates", () => {
  test("OFF by default: nothing is read, enqueued, claimed or sent", async () => {
    vi.stubEnv("BELEHRUNGEN_PE_EXPORT_ENABLED", "");
    expect(await runBelehrungPeExport()).toEqual({ enabled: false });
    expect(rpc.getPePolicy).not.toHaveBeenCalled();
    expect(rpc.enqueuePeExports).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
  test("only the literal value true opens it", async () => {
    vi.stubEnv("BELEHRUNGEN_PE_EXPORT_ENABLED", "1");
    expect(await runBelehrungPeExport()).toEqual({ enabled: false });
  });
  test.each([
    ["no cutoff", { cutoffAt: null, categoryId: "PERS" }, "no_cutoff"],
    ["no approved destination", { cutoffAt: "2026-11-20T00:00:00Z", categoryId: null }, "no_destination"],
    ["a malformed category", { cutoffAt: "2026-11-20T00:00:00Z", categoryId: "bad category!" }, "no_destination"],
    ["an unreadable policy", "error", "policy_unreadable"],
  ])("the switch alone never uploads: %s", async (_name, policy, blocked) => {
    rpc.getPePolicy.mockResolvedValue(policy);
    expect(await runBelehrungPeExport()).toEqual({ enabled: true, blocked });
    expect(rpc.enqueuePeExports).not.toHaveBeenCalled();
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
    expect(listEntries).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("refusals before any claim or upload", () => {
  test("still a candidate in zvoove -> deferred, no claim, no upload", async () => {
    getLink.mockResolvedValue({ resourceType: "candidate", resourceId: "55" });
    resolveResource.mockResolvedValue({ success: true, resource: { found: true, resourceType: "candidate", resourceId: "55" } });
    expect(await runBelehrungPeExport()).toMatchObject({ deferredCandidate: 1, exported: 0 });
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test("a candidate converted since the link was cached is uploaded to the employee", async () => {
    getLink.mockResolvedValue({ resourceType: "candidate", resourceId: "100006887" });
    resolveResource.mockResolvedValue({ success: true, resource: { found: true, resourceType: "employee", resourceId: "100006887" } });
    expect(await runBelehrungPeExport()).toMatchObject({ exported: 1 });
  });

  test("no zvoove link / link unreadable -> skipped without a claim", async () => {
    getLink.mockResolvedValue(null);
    expect(await runBelehrungPeExport()).toMatchObject({ skippedOther: 1 });
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
  });

  test("document not finalized or unreadable reference -> skipped", async () => {
    getRef.mockResolvedValue({ ...REF, status: "failed", pdfSha256: null });
    expect(await runBelehrungPeExport()).toMatchObject({ skippedOther: 1 });
    getRef.mockResolvedValue("error");
    expect(await runBelehrungPeExport()).toMatchObject({ skippedOther: 1 });
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
  });

  test("identity not recorded on the document -> blocked, never uploaded", async () => {
    getRef.mockResolvedValue({ ...REF, identityBasis: "legacy_unrecorded" });
    expect(await runBelehrungPeExport()).toMatchObject({ blockedIdentity: 1 });
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "identity_not_recorded");
    expect(upload).not.toHaveBeenCalled();
  });

  test("identity mismatch -> blocked with the closed reason, no claim", async () => {
    checkIdentity.mockResolvedValue("mismatch");
    expect(await runBelehrungPeExport()).toMatchObject({ blockedIdentity: 1 });
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "identity_not_matching");
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test("an unresolved candidate-to-employee transition blocks (candidate-id PDF, payroll number now present)", async () => {
    identityCore.mockResolvedValue({ success: true, identity: { id: 100006887, externalPayrollEmployeeNumber: 4711 } });
    checkIdentity.mockImplementation(async (_doc: string, verified: { source: string }) =>
      verified.source === "candidate_id" ? "mismatch" : "transition_evidence_required",
    );
    expect(await runBelehrungPeExport()).toMatchObject({ blockedIdentity: 1 });
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "identity_transition_evidence_required");
    expect(upload).not.toHaveBeenCalled();
  });

  test("a payroll-number PDF whose employee has no payroll number -> blocked", async () => {
    getRef.mockResolvedValue({ ...REF, personalnummerSource: "external_payroll_employee_number" });
    expect(await runBelehrungPeExport()).toMatchObject({ blockedIdentity: 1 });
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "identity_unavailable");
    expect(checkIdentity).not.toHaveBeenCalled();
  });

  test("the live employee is not the linked id -> blocked as unresolved", async () => {
    identityCore.mockResolvedValue({ success: true, identity: { id: 999, externalPayrollEmployeeNumber: null } });
    expect(await runBelehrungPeExport()).toMatchObject({ blockedOther: 1 });
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "employee_unresolved");
    expect(checkIdentity).not.toHaveBeenCalled();
  });

  test("a failed identity read or check changes no state and uploads nothing", async () => {
    identityCore.mockResolvedValue({ success: false, error: { code: "timeout" } });
    expect(await runBelehrungPeExport()).toMatchObject({ skippedOther: 1 });
    identityCore.mockResolvedValue({ success: true, identity: { id: 100006887, externalPayrollEmployeeNumber: null } });
    checkIdentity.mockResolvedValue("error");
    expect(await runBelehrungPeExport()).toMatchObject({ skippedOther: 1 });
    expect(rpc.noteBlockPeExport).not.toHaveBeenCalled();
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
  });

  test("bytes that do not verify, or are over the size limit -> blocked, no claim", async () => {
    loadBytes.mockResolvedValue({ status: "unavailable" });
    expect(await runBelehrungPeExport()).toMatchObject({ blockedOther: 1 });
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "document_unreadable");
    loadBytes.mockResolvedValue({ ...BYTES, bytes: Buffer.alloc(9_900_001) });
    await runBelehrungPeExport();
    expect(rpc.noteBlockPeExport).toHaveBeenCalledWith("exp-1", "file_too_large");
    expect(rpc.claimPeExport).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("upload", () => {
  test("uploads the verified bytes once with the approved category, description and creation date; no validity", async () => {
    const summary = await runBelehrungPeExport();
    expect(summary).toMatchObject({ enabled: true, exported: 1, failed: 0 });
    expect(upload).toHaveBeenCalledTimes(1);
    const call = upload.mock.calls[0][0];
    expect(call).toMatchObject({ employeeResourceId: "100006887", filename: FILENAME, mimeType: "application/pdf", expectedSha256: SHA, fileBuffer: BYTES.bytes });
    expect(call.fields).toEqual({
      DocumentCategoryId: "PERS",
      Description: "Belehrungsnachweis (Sicherheitsbelehrung, Folgebelehrung Infektionsschutz) vom 18.11.2026",
      CreatedAt: "2026-11-18T00:00:00",
    });
    expect(call.fields).not.toHaveProperty("ValidFrom");
    expect(call.fields).not.toHaveProperty("ValidTo");
    expect(rpc.claimPeExport).toHaveBeenCalledWith(
      expect.objectContaining({ exportId: "exp-1", zvooveEmployeeId: "100006887", categoryId: "PERS", pdfSha256: SHA, byteSize: 1234, maxAttempts: 5 }),
    );
    expect(rpc.finalizePeExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", contactId: 7, contactDbId: 8 });
  });

  test("the complete list is read BEFORE the claim's upload and an unreadable list means no upload", async () => {
    listEntries.mockResolvedValue({ ok: false, failure: { errorCode: "invalid_response", listIssue: "too_many_pages" } });
    expect(await runBelehrungPeExport()).toMatchObject({ failed: 1, exported: 0 });
    expect(rpc.failPeExport).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "preread_list_too_many_pages" }));
    expect(upload).not.toHaveBeenCalled();
  });

  test("a byte-identical file already in zvoove is adopted, never uploaded again", async () => {
    listEntries.mockResolvedValue({ ok: true, data: [{ contactId: 5, contactDbId: 6, fileName: FILENAME }, { contactId: 1, contactDbId: 2, fileName: "Lohn.pdf" }] });
    readback.mockResolvedValue({ match: true });
    expect(await runBelehrungPeExport()).toMatchObject({ adopted: 1, exported: 0 });
    expect(readback).toHaveBeenCalledTimes(1); // only the same-named candidate is read, not the whole list
    expect(upload).not.toHaveBeenCalled();
    expect(rpc.finalizePeExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", contactId: 5, contactDbId: 6 });
  });

  test("an employee with hundreds of documents is not blocked by the content-comparison limit", async () => {
    listEntries.mockResolvedValue({ ok: true, data: Array.from({ length: 400 }, (_, i) => ({ contactId: i, contactDbId: i, fileName: `Lohn_${i}.pdf` })) });
    expect(await runBelehrungPeExport()).toMatchObject({ exported: 1 });
    expect(readback).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test("same name but different bytes, or two identical copies -> reconciliation_required, never re-sent", async () => {
    listEntries.mockResolvedValue({ ok: true, data: [{ contactId: 5, contactDbId: 6, fileName: FILENAME }] });
    readback.mockResolvedValue({ match: false });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciliationRequired: 1 });
    expect(rpc.failPeExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "name_collision_content_differs" }));
    listEntries.mockResolvedValue({ ok: true, data: [{ contactId: 5, contactDbId: 6, fileName: FILENAME }, { contactId: 7, contactDbId: 8, fileName: FILENAME }] });
    readback.mockResolvedValue({ match: true });
    await runBelehrungPeExport();
    expect(rpc.failPeExport).toHaveBeenLastCalledWith(expect.objectContaining({ errorCode: "duplicate_remote_files" }));
    expect(upload).not.toHaveBeenCalled();
  });

  test("an unreadable candidate's content means no upload (retryable, nothing written)", async () => {
    listEntries.mockResolvedValue({ ok: true, data: [{ contactId: 5, contactDbId: 6, fileName: FILENAME }] });
    readback.mockResolvedValue({ match: null, failure: { errorCode: "timeout" } });
    expect(await runBelehrungPeExport()).toMatchObject({ failed: 1 });
    expect(rpc.failPeExport).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "preread_content_unreadable" }));
    expect(upload).not.toHaveBeenCalled();
  });

  test("a rejected upload is failed (retryable); it is attempted once per run", async () => {
    upload.mockResolvedValue({ outcome: "failed", failureStage: "file_upload", errorCode: "forbidden", errorHttpStatus: 403 });
    expect(await runBelehrungPeExport()).toMatchObject({ failed: 1, exported: 0 });
    expect(rpc.failPeExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", status: "failed", errorCode: "file_upload_forbidden_403" });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test("an uncertain upload that reconciliation cannot confirm is reconciliation_required, with the file identity when known", async () => {
    upload.mockResolvedValue({ outcome: "reconciliation_required", failureStage: "file_readback", errorCode: "invalid_response", zvooveContactId: 9, zvooveContactDbId: 10 });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciliationRequired: 1, exported: 0 });
    expect(rpc.failPeExport).toHaveBeenCalledWith({
      exportId: "exp-1", claimToken: "tok", status: "reconciliation_required", errorCode: "file_readback_invalid_response", contactId: 9, contactDbId: 10,
    });
  });

  test("a failed claim (lost the race) uploads nothing", async () => {
    rpc.claimPeExport.mockResolvedValue(null);
    expect(await runBelehrungPeExport()).toMatchObject({ skippedOther: 1 });
    expect(listEntries).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test("a failed recording after a successful upload counts no export and never uploads again", async () => {
    rpc.finalizePeExport.mockResolvedValue(false);
    expect(await runBelehrungPeExport()).toMatchObject({ exported: 0, skippedOther: 1 });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test("OSH state is never read or written by this job", async () => {
    await runBelehrungPeExport();
    expect(JSON.stringify([...Object.values(rpc).flatMap((m) => m.mock.calls)])).not.toMatch(/osh/i);
  });
});

describe("reconciliation of earlier uncertain uploads", () => {
  const STORED = { ...ROW, status: "reconciliation_required", zvooveEmployeeId: "100006887", pdfSha256: SHA, byteSize: 1234 };
  beforeEach(() => {
    rpc.listClaimablePeExports.mockResolvedValue([]);
    rpc.listReconciliationPeExports.mockResolvedValue([STORED]);
  });

  test("a recorded file identity is verified byte-for-byte and then finalized without a token", async () => {
    rpc.listReconciliationPeExports.mockResolvedValue([{ ...STORED, zvooveContactId: 9, zvooveContactDbId: 10 }]);
    readback.mockResolvedValue({ match: true });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciled: 1 });
    expect(rpc.finalizePeExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: null, contactId: 9, contactDbId: 10 });
    expect(upload).not.toHaveBeenCalled();
  });

  test("a recorded file whose bytes differ stays reconciliation_required", async () => {
    rpc.listReconciliationPeExports.mockResolvedValue([{ ...STORED, zvooveContactId: 9, zvooveContactDbId: 10 }]);
    readback.mockResolvedValue({ match: false });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciled: 0 });
    expect(rpc.finalizePeExport).not.toHaveBeenCalled();
  });

  test("without a recorded identity exactly one byte-identical same-named file resolves it", async () => {
    listEntries.mockResolvedValue({ ok: true, data: [{ contactId: 5, contactDbId: 6, fileName: FILENAME }] });
    readback.mockResolvedValue({ match: true });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciled: 1 });
    expect(rpc.finalizePeExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: null, contactId: 5, contactDbId: 6 });
  });

  test("no remote copy, an unreadable list, or two copies leave it for manual review; nothing is uploaded", async () => {
    listEntries.mockResolvedValue({ ok: true, data: [] });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciled: 0 });
    listEntries.mockResolvedValue({ ok: false, failure: { errorCode: "timeout" } });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciled: 0 });
    listEntries.mockResolvedValue({ ok: true, data: [{ contactId: 5, contactDbId: 6, fileName: FILENAME }, { contactId: 7, contactDbId: 8, fileName: FILENAME }] });
    readback.mockResolvedValue({ match: true });
    expect(await runBelehrungPeExport()).toMatchObject({ reconciled: 0 });
    expect(rpc.finalizePeExport).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("pure helpers", () => {
  test("the creation date is the Berlin completion day, not the UTC day", () => {
    expect(buildPeUploadFields({ categoryId: "X", submittedAt: "2026-11-18T23:30:00Z" }).CreatedAt).toBe("2026-11-19T00:00:00");
    expect(buildPeUploadFields({ categoryId: "X", submittedAt: "2026-11-18T23:30:00Z" }).Description).toContain("19.11.2026");
  });
  test("the fingerprint binds employee, bytes, category and file name", () => {
    const base = { employeeId: "1", pdfSha256: SHA, categoryId: "A", filename: "f.pdf" };
    const fp = peRequestFingerprint(base);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(peRequestFingerprint({ ...base, employeeId: "2" })).not.toBe(fp);
    expect(peRequestFingerprint({ ...base, categoryId: "B" })).not.toBe(fp);
    expect(peRequestFingerprint({ ...base, pdfSha256: "b".repeat(64) })).not.toBe(fp);
  });
});
