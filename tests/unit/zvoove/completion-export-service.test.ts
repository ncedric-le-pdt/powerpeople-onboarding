import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  exportCompletionRow,
  queueAndExportCompletionDocument,
  runCompletionExportJob,
} from "@/lib/zvoove/outbound/completion-export-service";

vi.mock("server-only", () => ({}));

const rpc = {
  claim: vi.fn(),
  row: vi.fn(),
  markStarted: vi.fn(),
  finalize: vi.fn(),
  settle: vi.fn(),
  enqueue: vi.fn(),
  enqueueSince: vi.fn(),
  listDue: vi.fn(),
  sweep: vi.fn(),
};
vi.mock("@/lib/zvoove/outbound/completion-export-rpc", () => ({
  claimCompletionExport: (...a: unknown[]) => rpc.claim(...a),
  getCompletionExportRow: (...a: unknown[]) => rpc.row(...a),
  markCompletionUploadStarted: (...a: unknown[]) => rpc.markStarted(...a),
  finalizeCompletionExport: (...a: unknown[]) => rpc.finalize(...a),
  settleCompletionExport: (...a: unknown[]) => rpc.settle(...a),
  enqueueCompletionExport: (...a: unknown[]) => rpc.enqueue(...a),
  enqueueCompletionExportsSince: (...a: unknown[]) => rpc.enqueueSince(...a),
  listDueCompletionExports: (...a: unknown[]) => rpc.listDue(...a),
  sweepStaleCompletionExports: (...a: unknown[]) => rpc.sweep(...a),
}));

const iface = { ref: vi.fn(), check: vi.fn(), load: vi.fn() };
vi.mock("@/lib/belehrungen/completion/export-interface", () => ({
  getCompletionExportRef: (...a: unknown[]) => iface.ref(...a),
  checkCompletionIdentity: (...a: unknown[]) => iface.check(...a),
  loadVerifiedCompletionBytes: (...a: unknown[]) => iface.load(...a),
}));

const adapter = { upload: vi.fn(), list: vi.fn() };
vi.mock("@/lib/zvoove/outbound/candidate-document-adapter", () => ({
  exportDocumentToCandidate: (...a: unknown[]) => adapter.upload(...a),
  listCandidateFileIdentities: (...a: unknown[]) => adapter.list(...a),
}));

const presence = vi.fn();
vi.mock("@/lib/zvoove/outbound/document-presence", () => ({
  RECOVERY_TIME_BUDGET_MS: 120_000,
  verifyRemoteDocumentPresence: (...a: unknown[]) => presence(...a),
}));

const getLink = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-export-rpc", () => ({ getApplicantZvooveIdentityLink: (...a: unknown[]) => getLink(...a) }));
const core = vi.fn();
vi.mock("@/lib/zvoove/outbound/personalnummer-identity-resolver", () => ({ resolvePersonalnummerIdentityCore: (...a: unknown[]) => core(...a) }));
const logRead = vi.fn();
vi.mock("@/lib/zvoove/outbound/identity-read-diagnostic", () => ({ logIdentityReadFailure: (...a: unknown[]) => logRead(...a) }));
vi.mock("@/lib/zvoove/outbound/applicant-identity-names", () => ({ loadApplicantIdentityNames: vi.fn().mockResolvedValue(null) }));

const SHA = "a".repeat(64);
const ROW = { id: "exp-1", documentId: "doc-1", applicantId: "app-1", pdfSha256: SHA, byteSize: 7, status: "in_flight", attempts: 1 };
const REF = { status: "finalized", pdfSha256: SHA, byteSize: 7, exportFilename: "Belehrungsnachweis_2026-11-20_aaaaaaaa.pdf" };
const LINK = { personalnummer: "100007136", personalnummerSource: "candidate_id", resourceType: "candidate", resourceId: "100007136" };
const BYTES = Buffer.from("%PDF-1.");
const UPLOAD_OK = { outcome: "success", zvooveKontaktId: 5, zvooveContactId: 77, zvooveContactDbId: 1 };

const calls = (m: ReturnType<typeof vi.fn>) => m.mock.calls.map((c) => c[0]);
const settledStatuses = () => calls(rpc.settle).map((c: { status: string }) => c.status);

beforeEach(() => {
  vi.stubEnv("ZVOOVE_COMPLETION_EXPORT_ENABLED", "true");
  vi.stubEnv("ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM", "");
  Object.values(rpc).forEach((m) => m.mockReset());
  Object.values(iface).forEach((m) => m.mockReset());
  Object.values(adapter).forEach((m) => m.mockReset());
  [presence, getLink, core, logRead].forEach((m) => m.mockReset());
  rpc.claim.mockResolvedValue({ claimToken: "tok" });
  rpc.row.mockResolvedValue(ROW);
  rpc.markStarted.mockResolvedValue(true);
  rpc.finalize.mockResolvedValue(true);
  rpc.settle.mockResolvedValue(true);
  rpc.enqueue.mockResolvedValue("exp-1");
  rpc.enqueueSince.mockResolvedValue(0);
  rpc.sweep.mockResolvedValue(0);
  rpc.listDue.mockResolvedValue([]);
  iface.ref.mockResolvedValue(REF);
  iface.check.mockResolvedValue("match");
  iface.load.mockResolvedValue({ status: "ok", bytes: BYTES, sha256: SHA, byteSize: 7 });
  getLink.mockResolvedValue(LINK);
  core.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "100007136", changed: false });
  presence.mockResolvedValue({ outcome: "no_match", filesChecked: 2 });
  adapter.upload.mockResolvedValue(UPLOAD_OK);
});

describe("verified candidate", () => {
  test("uploads once through the existing candidate adapter to a PE Kontakt, with the deterministic filename, and records the file identity", async () => {
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("exported");
    expect(adapter.upload).toHaveBeenCalledTimes(1);
    expect(adapter.upload).toHaveBeenCalledWith(
      expect.objectContaining({
        candidateResourceId: "100007136",
        kontaktType: "PE",
        filename: REF.exportFilename,
        mimeType: "application/pdf",
        expectedSha256: SHA,
        fileBuffer: BYTES,
      }),
    );
    expect(rpc.markStarted).toHaveBeenCalledTimes(1);
    expect(rpc.markStarted.mock.invocationCallOrder[0]).toBeLessThan(adapter.upload.mock.invocationCallOrder[0]);
    expect(rpc.finalize).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", contactId: 77, contactDbId: 1, kontaktId: 5 });
    expect(rpc.settle).not.toHaveBeenCalled();
  });

  test("the identity is checked against the live record, the authoritative completion check gets the verified identity, and the remote files are read before the write", async () => {
    await exportCompletionRow({ exportId: "exp-1", mode: "upload" });
    expect(core).toHaveBeenCalledWith("100007136", "candidate", "100007136", "candidate_id", expect.any(Function));
    expect(iface.check).toHaveBeenCalledWith("doc-1", { personalnummer: "100007136", source: "candidate_id" });
    expect(presence.mock.invocationCallOrder[0]).toBeLessThan(adapter.upload.mock.invocationCallOrder[0]);
    expect(presence.mock.calls[0][0]).toMatchObject({ expectedSha256: SHA, expectedBytes: 7 });
  });

  test("a byte-identical copy already in zvoove (also in an existing PE Kontakt) is adopted, never uploaded again", async () => {
    presence.mockResolvedValue({ outcome: "found", file: { contactId: 9, contactDbId: 2 }, matchingFiles: 1 });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("adopted");
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(rpc.markStarted).not.toHaveBeenCalled();
    expect(rpc.finalize).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", contactId: 9, contactDbId: 2, kontaktId: null });
  });

  test("an unreadable remote listing sends nothing and retries later", async () => {
    presence.mockResolvedValue({ outcome: "unknown", reason: "listing_failed" });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "presence_unknown", retryMinutes: 10 }));
  });
});

describe("duplicate triggers and concurrency", () => {
  test("a row that is claimed elsewhere or already settled does nothing at all", async () => {
    rpc.claim.mockResolvedValue(null);
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("claimed_elsewhere");
    expect(iface.ref).not.toHaveBeenCalled();
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(presence).not.toHaveBeenCalled();
  });

  test("two workers on one row: only the claim holder uploads", async () => {
    rpc.claim.mockResolvedValueOnce({ claimToken: "tok" }).mockResolvedValueOnce(null);
    const results = await Promise.all([
      exportCompletionRow({ exportId: "exp-1", mode: "upload" }),
      exportCompletionRow({ exportId: "exp-1", mode: "upload" }),
    ]);
    expect(results.sort()).toEqual(["claimed_elsewhere", "exported"]);
    expect(adapter.upload).toHaveBeenCalledTimes(1);
  });

  test("a lost claim before the write (upload-started marker refused) never writes", async () => {
    rpc.markStarted.mockResolvedValue(false);
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("claimed_elsewhere");
    expect(adapter.upload).not.toHaveBeenCalled();
  });
});

describe("confirmed employee", () => {
  test("is blocked with a clear reason: no upload, no Kontakt, no remote read, nothing retried", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "100007136", changed: true });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("blocked_employee");
    expect(rpc.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: "blocked_employee", errorCode: "employee_converted", blockReason: "employee_converted" }),
    );
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(adapter.list).not.toHaveBeenCalled();
    expect(presence).not.toHaveBeenCalled();
    expect(iface.load).not.toHaveBeenCalled();
  });

  test("a cached 'employee' link (e.g. corrected by an Office export) is blocked the same way and never routed to an employee file", async () => {
    getLink.mockResolvedValue({ ...LINK, resourceType: "employee" });
    core.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "100007136", changed: false });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("blocked_employee");
    expect(core).toHaveBeenCalledWith("100007136", "employee", "100007136", "candidate_id", expect.anything());
    expect(adapter.upload).not.toHaveBeenCalled();
  });

  test("a cached 'candidate' link whose candidate record is verified still uploads to that candidate's Kontakt", async () => {
    getLink.mockResolvedValue({ ...LINK, resourceType: "candidate" });
    core.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "100007136", changed: false });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("exported");
    expect(adapter.upload).toHaveBeenCalledTimes(1);
  });

  test("an unconfirmable transition is an identity block, not an employee verdict", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "1", changed: true });
    iface.check.mockResolvedValue("transition_evidence_required");
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("blocked_identity");
    expect(rpc.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: "blocked_identity", blockReason: "identity_transition_evidence_required" }),
    );
    expect(adapter.upload).not.toHaveBeenCalled();
  });
});

describe("identity blocks", () => {
  test.each([
    ["personalnummer_mismatch", "identity_mismatch"],
    ["personalnummer_mismatch_after_fallback", "identity_mismatch"],
    ["personalnummer_unverified", "identity_unverified"],
    ["personalnummer_name_match_unconfirmed", "identity_name_match_unconfirmed"],
    ["zvoove_identity_reconciliation_required", "identity_unresolvable"],
  ])("resolver %s blocks the export as %s without any write", async (errorCode, reason) => {
    core.mockResolvedValue({ resolved: false, errorCode });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("blocked_identity");
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "blocked_identity", blockReason: reason }));
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(presence).not.toHaveBeenCalled();
  });

  test.each([
    ["mismatch", "identity_mismatch"],
    ["not_recorded", "identity_not_recorded"],
    ["no_link", "identity_no_link"],
    ["transition_evidence_required", "identity_transition_evidence_required"],
  ])("completion identity check %s blocks as %s: only 'match' permits export", async (word, reason) => {
    iface.check.mockResolvedValue(word);
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("blocked_identity");
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "blocked_identity", blockReason: reason }));
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(iface.load).not.toHaveBeenCalled();
  });

  test("no stored link is an identity block; an unresolved link waits without using up the attempt", async () => {
    getLink.mockResolvedValueOnce(null);
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("blocked_identity");
    getLink.mockResolvedValueOnce({ ...LINK, resourceId: null });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("deferred");
    expect(rpc.settle).toHaveBeenLastCalledWith(expect.objectContaining({ status: "pending", errorCode: "link_not_ready" }));
    expect(adapter.upload).not.toHaveBeenCalled();
  });
});

describe("zvoove or storage unavailable", () => {
  test("a transient identity read failure is a retryable failure, separate from a confirmed employee", async () => {
    core.mockResolvedValue({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "zvoove_read_failed" }));
    expect(settledStatuses()).not.toContain("blocked_employee");
    expect(adapter.upload).not.toHaveBeenCalled();
  });

  test("backoff grows with the attempt count", async () => {
    core.mockResolvedValue({ resolved: false, errorCode: "zvoove_read_failed" });
    rpc.row.mockResolvedValue({ ...ROW, attempts: 3 });
    await exportCompletionRow({ exportId: "exp-1", mode: "upload" });
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ retryMinutes: 120 }));
  });

  test("unreadable or altered stored bytes, an unfinalized document and a checksum drift never reach zvoove", async () => {
    iface.load.mockResolvedValue({ status: "unavailable" });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    iface.load.mockResolvedValue({ status: "ok", bytes: BYTES, sha256: "b".repeat(64), byteSize: 7 });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    iface.ref.mockResolvedValue({ ...REF, status: "generating" });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    iface.ref.mockResolvedValue({ ...REF, pdfSha256: "c".repeat(64) });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(calls(rpc.settle).map((c: { errorCode: string }) => c.errorCode)).toEqual([
      "source_unreadable",
      "document_changed",
      "document_not_ready",
      "document_changed",
    ]);
  });
});

describe("upload outcomes", () => {
  test("a failure before the file was sent (Kontakt lookup) is retried with backoff", async () => {
    adapter.upload.mockResolvedValue({ outcome: "failed", errorCode: "timeout", failureStage: "contact_lookup" });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "timeout" }));
  });

  test.each(["file_upload", "file_readback"])("an ambiguous result at stage %s is reconciliation_required and is never re-sent", async (stage) => {
    adapter.upload.mockResolvedValue({ outcome: "failed", errorCode: "timeout", failureStage: stage });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("reconciliation_required");
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required" }));
    expect(adapter.upload).toHaveBeenCalledTimes(1);
  });

  test("the adapter's own reconciliation_required outcome is recorded as such", async () => {
    adapter.upload.mockResolvedValue({ outcome: "reconciliation_required", failureStage: "file_readback", zvooveContactId: 1, zvooveContactDbId: 1 });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("reconciliation_required");
    expect(settledStatuses()).toEqual(["reconciliation_required"]);
  });

  test("a finalize that could not be recorded leaves the claim for the sweep: reconciliation, never a second upload", async () => {
    rpc.finalize.mockResolvedValue(false);
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("reconciliation_required");
    expect(adapter.upload).toHaveBeenCalledTimes(1);
    expect(rpc.settle).not.toHaveBeenCalled();
  });

  test("a worker crash during the upload settles nothing (the stale sweep decides) and never retries inline", async () => {
    adapter.upload.mockRejectedValue(new Error("boom"));
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "upload" })).toBe("failed");
    expect(rpc.settle).not.toHaveBeenCalled();
    expect(rpc.finalize).not.toHaveBeenCalled();
    expect(adapter.upload).toHaveBeenCalledTimes(1);
  });
});

describe("reconcile mode (after an uncertain upload)", () => {
  test("adopts a verified remote copy", async () => {
    presence.mockResolvedValue({ outcome: "found", file: { contactId: 9, contactDbId: 2 }, matchingFiles: 1 });
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "reconcile" })).toBe("adopted");
    expect(adapter.upload).not.toHaveBeenCalled();
  });

  test("never uploads: no match is not proof of absence", async () => {
    expect(await exportCompletionRow({ exportId: "exp-1", mode: "reconcile" })).toBe("reconciliation_required");
    expect(rpc.settle).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "not_found_remote" }));
    expect(adapter.upload).not.toHaveBeenCalled();
    expect(rpc.markStarted).not.toHaveBeenCalled();
  });

  test("never turns into an employee block or an identity block (the row may hold a possibly-landed file)", async () => {
    core.mockResolvedValue({ resolved: true, resourceType: "employee", resourceId: "1", changed: true });
    await exportCompletionRow({ exportId: "exp-1", mode: "reconcile" });
    iface.check.mockResolvedValue("mismatch");
    core.mockResolvedValue({ resolved: true, resourceType: "candidate", resourceId: "1", changed: false });
    await exportCompletionRow({ exportId: "exp-1", mode: "reconcile" });
    expect(settledStatuses()).toEqual(["reconciliation_required", "reconciliation_required"]);
  });
});

describe("gate, queue and job", () => {
  test("the event path queues the finalized document and exports it immediately", async () => {
    expect(await queueAndExportCompletionDocument("doc-1")).toBe("exported");
    expect(rpc.enqueue).toHaveBeenCalledWith("doc-1");
    expect(adapter.upload).toHaveBeenCalledTimes(1);
  });

  test("a duplicate event for the same document queues no second row and cannot upload twice", async () => {
    rpc.claim.mockResolvedValueOnce({ claimToken: "tok" }).mockResolvedValueOnce(null);
    expect(await queueAndExportCompletionDocument("doc-1")).toBe("exported");
    expect(await queueAndExportCompletionDocument("doc-1")).toBe("claimed_elsewhere");
    expect(rpc.enqueue).toHaveBeenCalledTimes(2);
    expect(adapter.upload).toHaveBeenCalledTimes(1);
  });

  test("with the gate closed the document is queued but zvoove is never touched", async () => {
    vi.stubEnv("ZVOOVE_COMPLETION_EXPORT_ENABLED", "");
    expect(await queueAndExportCompletionDocument("doc-1")).toBe("queued");
    expect(rpc.claim).not.toHaveBeenCalled();
    const summary = await runCompletionExportJob();
    expect(summary.enabled).toBe(false);
    expect(rpc.sweep).not.toHaveBeenCalled();
    expect(rpc.listDue).not.toHaveBeenCalled();
  });

  test("the job releases stale claims, queues missing rows, processes what is due and reports counters", async () => {
    rpc.sweep.mockResolvedValue(1);
    rpc.enqueueSince.mockResolvedValue(2);
    rpc.listDue.mockResolvedValue([
      { exportId: "exp-1", documentId: "doc-1", mode: "upload" },
      { exportId: "exp-2", documentId: "doc-2", mode: "reconcile" },
    ]);
    presence.mockResolvedValueOnce({ outcome: "no_match", filesChecked: 0 }).mockResolvedValueOnce({ outcome: "found", file: { contactId: 1, contactDbId: 1 }, matchingFiles: 1 });
    const summary = await runCompletionExportJob({ budgetMs: 1_000_000 });
    expect(summary).toMatchObject({ enabled: true, staleReleased: 1, enqueued: 2, due: 2, exported: 1, adopted: 1 });
    expect(rpc.listDue).toHaveBeenCalledWith({ limit: 10, maxAttempts: 5, maxReconcileAttempts: 6 });
  });

  test("rows that do not fit the time budget are left for the next run", async () => {
    rpc.listDue.mockResolvedValue([{ exportId: "exp-1", documentId: "doc-1", mode: "upload" }]);
    const summary = await runCompletionExportJob({ budgetMs: 1_000 });
    expect(summary.skipped).toBe(1);
    expect(rpc.claim).not.toHaveBeenCalled();
  });

  test("the sweep window is the last two days unless an explicit backfill date is configured", async () => {
    const now = Date.UTC(2026, 10, 20, 12);
    await runCompletionExportJob({ now: () => now });
    expect((rpc.enqueueSince.mock.calls[0][0] as Date).toISOString()).toBe("2026-11-18T12:00:00.000Z");
    vi.stubEnv("ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM", "2026-11-01T00:00:00Z");
    await runCompletionExportJob({ now: () => now });
    expect((rpc.enqueueSince.mock.calls[1][0] as Date).toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });
});
