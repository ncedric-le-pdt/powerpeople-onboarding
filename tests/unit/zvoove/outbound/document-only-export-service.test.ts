import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { exportDocumentsForApplicant } from "@/lib/zvoove/outbound/document-only-export-service";
import { acquireExportClaim, reconcileExportLink, finalizeExportAttempt } from "@/lib/zvoove/outbound/export-claim-rpc";
import { resolvePersonalnummerIdentityCore } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { fetchPpExportFields } from "@/lib/zvoove/outbound/pp-fields";
import { getZvooveCandidateFull, getZvooveEmployeeFull } from "@/lib/zvoove/outbound/full-fetch";
import { zvoovePut } from "@/lib/zvoove/http-client";
import { registerIdentityReadFailure, buildIdentityReadDiagnostic } from "@/lib/zvoove/outbound/identity-read-diagnostic";

vi.mock("@/lib/zvoove/outbound/export-claim-rpc", () => ({
  acquireExportClaim: vi.fn(),
  reconcileExportLink: vi.fn(),
  finalizeExportAttempt: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/personalnummer-identity-resolver", () => ({ resolvePersonalnummerIdentityCore: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-export-service", () => ({ runDocumentExportPhase: vi.fn() }));
// Profile-side modules: mocked only so the test can prove they are never used.
vi.mock("@/lib/zvoove/outbound/pp-fields", () => ({ fetchPpExportFields: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/full-fetch", () => ({ getZvooveCandidateFull: vi.fn(), getZvooveEmployeeFull: vi.fn() }));
vi.mock("@/lib/zvoove/http-client", () => ({ zvoovePut: vi.fn() }));

const mockAcquire = vi.mocked(acquireExportClaim);
const mockReconcile = vi.mocked(reconcileExportLink);
const mockFinalize = vi.mocked(finalizeExportAttempt);
const mockResolve = vi.mocked(resolvePersonalnummerIdentityCore);
const mockPhase = vi.mocked(runDocumentExportPhase);

const CLAIM = {
  claimToken: "11111111-1111-1111-1111-111111111111",
  attemptId: "22222222-2222-2222-2222-222222222222",
  applicantId: "33333333-3333-3333-3333-333333333333",
  personalnummer: "300006125",
  resourceType: "candidate" as const,
  zvooveResourceId: "300006125",
  zvooveOfficeId: 100,
  branch: "Mannheim",
  personalnummerSource: "candidate_id" as const,
};

const RESOLVED = { resolved: true as const, resourceType: "candidate" as const, resourceId: "300006125", changed: false, candidate: {} as never };

beforeEach(() => {
  vi.clearAllMocks();
  mockAcquire.mockResolvedValue({ outcome: "acquired", claim: CLAIM });
  mockResolve.mockResolvedValue(RESOLVED);
  mockFinalize.mockResolvedValue({ finalized: true });
  mockReconcile.mockResolvedValue({ reconciled: true });
  mockPhase.mockResolvedValue({ outcome: "clear", states: [], newlyExportedCount: 0 });
});

function expectNoProfileWrite() {
  expect(vi.mocked(fetchPpExportFields)).not.toHaveBeenCalled();
  expect(vi.mocked(zvoovePut)).not.toHaveBeenCalled();
  expect(vi.mocked(getZvooveCandidateFull)).not.toHaveBeenCalled();
  expect(vi.mocked(getZvooveEmployeeFull)).not.toHaveBeenCalled();
}

describe("exportDocumentsForApplicant — claim", () => {
  test("acquires a documents_only claim with the given branch and Office user", async () => {
    await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockAcquire).toHaveBeenCalledWith("app-1", "Mannheim", "office-1", "documents_only");
  });

  test("a concurrent claim never resolves identity, exports or finalizes", async () => {
    mockAcquire.mockResolvedValue({ outcome: "concurrent_export" });

    expect(await exportDocumentsForApplicant("app-1", "Mannheim", "office-1")).toEqual({ status: "concurrent_export" });
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockPhase).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
  });

  test("a denied claim (wrong branch / not exported / no link) reaches nothing else", async () => {
    mockAcquire.mockResolvedValue({ outcome: "denied", errorCode: "applicant_not_exportable" });

    expect(await exportDocumentsForApplicant("app-1", "Mannheim", "office-1")).toEqual({
      status: "claim_denied",
      errorCode: "applicant_not_exportable",
    });
    expect(mockResolve).not.toHaveBeenCalled();
    expect(mockPhase).not.toHaveBeenCalled();
    expectNoProfileWrite();
  });
});

describe("exportDocumentsForApplicant — orchestration", () => {
  test("verifies identity, runs only the document phase with the resolved target, and finalizes success — never touching profile fields", async () => {
    mockPhase.mockResolvedValue({ outcome: "clear", states: [{ documentId: "doc-1", state: "exported" }], newlyExportedCount: 1 });

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockResolve).toHaveBeenCalledWith("300006125", "candidate", "300006125", "candidate_id", expect.any(Function));
    expect(mockPhase).toHaveBeenCalledWith({
      claimToken: CLAIM.claimToken,
      applicantId: CLAIM.applicantId,
      officeBranch: "Mannheim",
      resolvedResourceType: "candidate",
      resolvedResourceId: "300006125",
      claimAcquiredAtMs: undefined,
      attemptId: CLAIM.attemptId,
    });
    expect(mockFinalize).toHaveBeenCalledTimes(1);
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ claimToken: CLAIM.claimToken, status: "success", attemptedFields: [] }));
    expect(result).toEqual({ status: "completed", newlyExportedCount: 1, documentStates: [{ documentId: "doc-1", state: "exported" }] });
    expectNoProfileWrite();
  });

  test("nothing new to send finalizes success with newlyExportedCount 0", async () => {
    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(result).toMatchObject({ status: "completed", newlyExportedCount: 0 });
  });

  test("document issues finalize partial_success and are reported as incomplete, with every document's state", async () => {
    mockPhase.mockResolvedValue({
      outcome: "issues",
      issues: [{ documentType: "residence_permit", outcome: "reconciliation_required" }],
      states: [
        { documentId: "doc-1", state: "exported" },
        { documentId: "doc-2", state: "reconciliation_required" },
      ],
      newlyExportedCount: 1,
    });

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "partial_success" }));
    expect(result).toMatchObject({ status: "incomplete", newlyExportedCount: 1 });
    expectNoProfileWrite();
  });

  test("a document phase that could not even read document state finalizes failed, never a silent success", async () => {
    mockPhase.mockResolvedValue({ outcome: "phase_error" });

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_error" }));
    expect(result).toEqual({ status: "failed", errorCode: "unexpected_error" });
  });

  test("an unresolvable identity finalizes failed with its code and never runs the document phase", async () => {
    mockResolve.mockResolvedValue({ resolved: false, errorCode: "personalnummer_mismatch" });

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockPhase).not.toHaveBeenCalled();
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "personalnummer_mismatch" }));
    expect(result).toEqual({ status: "failed", errorCode: "personalnummer_mismatch" });
  });

  test("a changed identity is reconciled under the claim before documents are sent to the new target", async () => {
    mockResolve.mockResolvedValue({ ...RESOLVED, resourceType: "employee", resourceId: "400000009", changed: true, employee: {} as never } as never);

    await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockReconcile).toHaveBeenCalledWith(CLAIM.applicantId, CLAIM.claimToken, "employee", "400000009");
    expect(mockPhase).toHaveBeenCalledWith(expect.objectContaining({ resolvedResourceType: "employee", resolvedResourceId: "400000009" }));
  });

  test("a failed reconciliation finalizes failed and sends no document", async () => {
    mockResolve.mockResolvedValue({ ...RESOLVED, changed: true });
    mockReconcile.mockResolvedValue({ reconciled: false });

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockPhase).not.toHaveBeenCalled();
    expect(result).toEqual({ status: "failed", errorCode: "zvoove_link_reconciliation_failed" });
  });

  test("an exception after the claim was taken still finalizes (releasing the claim) as failed/unexpected_error", async () => {
    mockPhase.mockRejectedValue(new Error("boom"));

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "unexpected_error" }));
    expect(result).toEqual({ status: "failed", errorCode: "unexpected_error" });
  });

  test("a finalize failure only adds finalizeFailed; the business outcome is unchanged", async () => {
    mockFinalize.mockResolvedValue({ finalized: false });

    const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

    expect(result).toMatchObject({ status: "completed", finalizeFailed: true });
  });
});

describe("identity read failure diagnostics (caller boundary)", () => {
  test("logs one zvoove_identity_read_failed event with the attempt id; the outcome is unchanged", async () => {
    const attemptId = "44444444-4444-4444-4444-444444444444";
    mockAcquire.mockResolvedValue({ outcome: "acquired", claim: { ...CLAIM, attemptId } });
    const failure = { resolved: false as const, errorCode: "zvoove_read_failed" as const };
    registerIdentityReadFailure(failure, buildIdentityReadDiagnostic("candidate_get", "primary", { code: "server_error", status: 500 }));
    mockResolve.mockResolvedValue(failure as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = await exportDocumentsForApplicant("app-1", "Mannheim", "office-1");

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
      expect(mockPhase).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
