import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { attestReceiptAbsent, reconcileUncertainReceiptExport } from "@/lib/zvoove/outbound/receipt-reconciliation-service";
import { acquireExportClaim, finalizeExportAttempt, reconcileExportLink } from "@/lib/zvoove/outbound/export-claim-rpc";
import { resolvePersonalnummerIdentityCore } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { findSettledReceiptExport, getFinalizedReceiptForExport, resolveReceiptExportByEvidence } from "@/lib/zvoove/outbound/receipt-export-rpc";
import { loadVerifiedReceiptBytes } from "@/lib/receipt/receipt-service";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart, zvoovePut } from "@/lib/zvoove/http-client";
import { registerIdentityReadFailure, buildIdentityReadDiagnostic } from "@/lib/zvoove/outbound/identity-read-diagnostic";

vi.mock("@/lib/zvoove/outbound/export-claim-rpc", () => ({
  acquireExportClaim: vi.fn(),
  finalizeExportAttempt: vi.fn(),
  reconcileExportLink: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/personalnummer-identity-resolver", () => ({ resolvePersonalnummerIdentityCore: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/receipt-export-rpc", () => ({
  findSettledReceiptExport: vi.fn(),
  getFinalizedReceiptForExport: vi.fn(),
  resolveReceiptExportByEvidence: vi.fn(),
}));
vi.mock("@/lib/receipt/receipt-service", () => ({ loadVerifiedReceiptBytes: vi.fn() }));
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: vi.fn(),
  zvooveGetBinary: vi.fn(),
  zvoovePostJson: vi.fn(),
  zvoovePostMultipart: vi.fn(),
  zvoovePut: vi.fn(),
}));

const mockAcquire = vi.mocked(acquireExportClaim);
const mockFinalize = vi.mocked(finalizeExportAttempt);
const mockIdentity = vi.mocked(resolvePersonalnummerIdentityCore);
const mockReceipt = vi.mocked(getFinalizedReceiptForExport);
const mockBytes = vi.mocked(loadVerifiedReceiptBytes);
const mockSettled = vi.mocked(findSettledReceiptExport);
const mockResolve = vi.mocked(resolveReceiptExportByEvidence);
const mockGet = vi.mocked(zvooveGet);
const mockGetBinary = vi.mocked(zvooveGetBinary);

const PDF = Buffer.from("%PDF-synthetic-receipt");
const SHA = createHash("sha256").update(PDF).digest("hex");
const ARGS = { applicantId: "app-1", officeBranch: "Mannheim", officeUserId: "user-1", note: "Kollegin hat in zvoove nachgesehen" };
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

function remoteFiles(files: Record<number, Buffer>) {
  mockGet.mockResolvedValue({ success: true, data: Object.keys(files).map((id) => ({ contactId: 7, contactDbId: Number(id) })) });
  mockGetBinary.mockImplementation(async (path: string) => {
    const id = Number(/documents\/\d+\/(\d+)\/content/.exec(path)![1]);
    return { success: true, data: files[id] };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mockAcquire.mockResolvedValue({ outcome: "acquired", claim: CLAIM });
  mockFinalize.mockResolvedValue({ finalized: true });
  vi.mocked(reconcileExportLink).mockResolvedValue({ reconciled: true });
  mockIdentity.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "100007136", changed: false });
  mockReceipt.mockResolvedValue({
    ref: { receiptId: "receipt-1", applicantId: "app-1", storagePath: "p", pdfSha256: SHA, byteSize: PDF.length, submittedAt: "2026-10-14T08:30:00Z" },
    exportState: "reconciliation_required",
  });
  mockBytes.mockResolvedValue({ ok: true, bytes: PDF });
  mockSettled.mockResolvedValue({ status: "reconciliation_required", zvooveContactId: null, zvooveContactDbId: null });
  mockResolve.mockResolvedValue({ resolved: true, resolution: "released" });
});

function neverWritesToZvoove() {
  expect(vi.mocked(zvoovePostMultipart)).not.toHaveBeenCalled();
  expect(vi.mocked(zvoovePostJson)).not.toHaveBeenCalled();
  expect(vi.mocked(zvoovePut)).not.toHaveBeenCalled();
}

describe("reconcileUncertainReceiptExport (search)", () => {
  test("an identical file already exists in Zvoove: the receipt is adopted, nothing is uploaded", async () => {
    remoteFiles({ 1: Buffer.from("other"), 2: PDF });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });

    const result = await reconcileUncertainReceiptExport(ARGS);

    expect(result).toEqual({ status: "adopted_existing", documentId: "receipt-1" });
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "adopted_existing",
        submissionReceiptId: "receipt-1",
        sha256Checksum: SHA,
        documentRoute: "PE",
        zvooveContactId: 7,
        zvooveContactDbId: 2,
        resolvedBy: "user-1",
      }),
    );
    neverWritesToZvoove();
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
  });

  test("no identical file: nothing changes (the Zvoove list is never proof of absence)", async () => {
    remoteFiles({ 1: Buffer.from("other") });
    const result = await reconcileUncertainReceiptExport(ARGS);
    expect(result).toEqual({ status: "no_match_found" });
    expect(mockResolve).not.toHaveBeenCalled();
    neverWritesToZvoove();
  });

  test("a Zvoove listing that cannot be read changes nothing", async () => {
    mockGet.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    const result = await reconcileUncertainReceiptExport(ARGS);
    expect(result).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("a receipt that is not awaiting reconciliation is not reconcilable", async () => {
    mockSettled.mockResolvedValue({ status: "success", zvooveContactId: 5, zvooveContactDbId: 0 });
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "not_reconcilable" });
    mockSettled.mockResolvedValue(null);
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "not_reconcilable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("no finalized receipt, or one whose stored bytes fail verification, is never reconciled", async () => {
    mockReceipt.mockResolvedValue(null);
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "not_reconcilable" });
    mockReceipt.mockResolvedValueOnce("error");
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "unclear", reason: "verification_incomplete" });
    mockReceipt.mockResolvedValueOnce({
      ref: { receiptId: "receipt-1", applicantId: "app-1", storagePath: "p", pdfSha256: SHA, byteSize: 1, submittedAt: "2026-10-14T08:30:00Z" },
      exportState: "reconciliation_required",
    });
    mockBytes.mockResolvedValue({ ok: false, reason: "integrity_failed" });
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "unclear", reason: "verification_incomplete" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("a blank reason does nothing, and a concurrent export or denied claim is reported", async () => {
    expect(await reconcileUncertainReceiptExport({ ...ARGS, note: "   " })).toEqual({ status: "failed", errorCode: "unexpected_error" });
    expect(mockAcquire).not.toHaveBeenCalled();
    mockAcquire.mockResolvedValue({ outcome: "concurrent_export" });
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "concurrent_export" });
    mockAcquire.mockResolvedValue({ outcome: "denied", errorCode: "applicant_not_exportable" });
    expect(await reconcileUncertainReceiptExport(ARGS)).toEqual({ status: "claim_denied", errorCode: "applicant_not_exportable" });
  });

  test("always finalizes the claim it took, even when the identity cannot be resolved", async () => {
    mockIdentity.mockResolvedValue({ resolved: false, errorCode: "personalnummer_mismatch" } as never);
    const result = await reconcileUncertainReceiptExport(ARGS);
    expect(result).toEqual({ status: "failed", errorCode: "personalnummer_mismatch" });
    expect(mockFinalize).toHaveBeenCalledTimes(1);
  });
});

describe("attestReceiptAbsent", () => {
  test("releases the uncertain row for a normal retry and records the attestation with the evidence", async () => {
    remoteFiles({ 1: Buffer.from("other") });
    const result = await attestReceiptAbsent(ARGS);
    expect(result).toEqual({ status: "released", documentId: "receipt-1" });
    expect(mockResolve).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "attested_absent", submissionReceiptId: "receipt-1", note: expect.stringContaining("Office bestätigt") }),
    );
    neverWritesToZvoove();
  });

  test("an identical copy that IS found wins over the attestation", async () => {
    remoteFiles({ 3: PDF });
    mockResolve.mockResolvedValue({ resolved: true, resolution: "adopted" });
    expect(await attestReceiptAbsent(ARGS)).toEqual({ status: "adopted_existing", documentId: "receipt-1" });
    expect(mockResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "adopted_existing" }));
  });

  test("an uncertain row that names a Zvoove file can never be released as missing", async () => {
    mockSettled.mockResolvedValue({ status: "reconciliation_required", zvooveContactId: 7, zvooveContactDbId: 9 });
    remoteFiles({ 1: Buffer.from("other"), 9: Buffer.from("different content") });
    expect(await attestReceiptAbsent(ARGS)).toEqual({ status: "not_releasable" });
    expect(mockResolve).not.toHaveBeenCalled();
  });

  test("the database's too-recent and not-awaiting refusals are passed through", async () => {
    remoteFiles({ 1: Buffer.from("other") });
    mockResolve.mockResolvedValue({ resolved: false, reason: "too_recent" });
    expect(await attestReceiptAbsent(ARGS)).toEqual({ status: "too_recent" });
    mockResolve.mockResolvedValue({ resolved: false, reason: "not_awaiting" });
    expect(await attestReceiptAbsent(ARGS)).toEqual({ status: "not_reconcilable" });
    mockResolve.mockResolvedValue({ resolved: false, reason: "rejected" });
    expect(await attestReceiptAbsent(ARGS)).toEqual({ status: "unclear", reason: "recording_failed" });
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
      const result = await reconcileUncertainReceiptExport(ARGS);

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
