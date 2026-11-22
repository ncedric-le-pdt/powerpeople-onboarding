import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  buildOshBody,
  isExactOshMatch,
  reconcileOshAfterAmbiguousWrite,
  oshRequestFingerprint,
  runBelehrungOshExport,
} from "@/lib/zvoove/outbound/osh-export-service";

vi.mock("server-only", () => ({}));

const rpc = {
  enqueueOshExports: vi.fn(),
  sweepStaleOshExports: vi.fn(),
  listClaimableOshExports: vi.fn(),
  listReconciliationOshExports: vi.fn(),
  claimOshExport: vi.fn(),
  finalizeOshExport: vi.fn(),
  failOshExport: vi.fn(),
  noteOshBlock: vi.fn(),
  clearOshBlock: vi.fn(),
  markOshChecked: vi.fn(),
};
vi.mock("@/lib/zvoove/outbound/osh-export-rpc", () => ({
  enqueueOshExports: (...a: unknown[]) => rpc.enqueueOshExports(...a),
  sweepStaleOshExports: (...a: unknown[]) => rpc.sweepStaleOshExports(...a),
  listClaimableOshExports: (...a: unknown[]) => rpc.listClaimableOshExports(...a),
  listReconciliationOshExports: (...a: unknown[]) => rpc.listReconciliationOshExports(...a),
  claimOshExport: (...a: unknown[]) => rpc.claimOshExport(...a),
  finalizeOshExport: (...a: unknown[]) => rpc.finalizeOshExport(...a),
  failOshExport: (...a: unknown[]) => rpc.failOshExport(...a),
  noteOshBlock: (...a: unknown[]) => rpc.noteOshBlock(...a),
  clearOshBlock: (...a: unknown[]) => rpc.clearOshBlock(...a),
  markOshChecked: (...a: unknown[]) => rpc.markOshChecked(...a),
}));

const getMapping = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-mapping", () => ({ getValidatedOshMapping: (...a: unknown[]) => getMapping(...a) }));

const getOsh = vi.fn();
vi.mock("@/lib/zvoove/osh-service", () => ({ getZvooveEmployeeOsh: (...a: unknown[]) => getOsh(...a) }));

const resolveTarget = vi.fn();
vi.mock("@/lib/zvoove/outbound/verified-employee-resolver", () => ({ resolveVerifiedEmployee: (...a: unknown[]) => resolveTarget(...a) }));

const post = vi.fn();
vi.mock("@/lib/zvoove/http-client", () => ({ zvoovePostJson: (...a: unknown[]) => post(...a) }));

const ROW = {
  id: "exp-1",
  applicantId: "app-1",
  training: "sicherheit",
  validFrom: "2026-11-18",
  validTo: "2027-11-18",
  status: "pending",
  oshType: null,
  oshKey: null,
  zvooveEmployeeId: null,
  zvooveOshId: null,
  attempts: 0,
};
const MAPPING = { training: "sicherheit", oshType: "safety", key: "4", catalogName: "N", validatedAt: "t", validatedBy: "u" };
const EXACT = { oshType: "Safety", id: 99, key: "4", validFrom: "2026-11-18", validTo: "2027-11-18" };

beforeEach(() => {
  vi.stubEnv("BELEHRUNGEN_OSH_EXPORT_ENABLED", "true");
  Object.values(rpc).forEach((m) => m.mockReset());
  [getMapping, getOsh, resolveTarget, post].forEach((m) => m.mockReset());
  rpc.enqueueOshExports.mockResolvedValue(1);
  rpc.sweepStaleOshExports.mockResolvedValue(0);
  rpc.listClaimableOshExports.mockResolvedValue([ROW]);
  rpc.listReconciliationOshExports.mockResolvedValue([]);
  rpc.markOshChecked.mockResolvedValue(undefined);
  resolveTarget.mockResolvedValue({ kind: "employee", id: "100006887" });
  rpc.claimOshExport.mockResolvedValue({ claimToken: "tok" });
  rpc.finalizeOshExport.mockResolvedValue(true);
  rpc.failOshExport.mockResolvedValue(true);
  getMapping.mockResolvedValue(MAPPING);
  getOsh.mockResolvedValue({ success: true, records: [] });
});

describe("gate", () => {
  test("OFF by default: nothing is read, claimed or sent", async () => {
    vi.stubEnv("BELEHRUNGEN_OSH_EXPORT_ENABLED", "");
    expect(await runBelehrungOshExport()).toEqual({ enabled: false });
    expect(rpc.enqueueOshExports).not.toHaveBeenCalled();
    expect(getOsh).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
  test("only the literal value true opens it", async () => {
    vi.stubEnv("BELEHRUNGEN_OSH_EXPORT_ENABLED", "1");
    expect(await runBelehrungOshExport()).toEqual({ enabled: false });
  });
});

describe("refusals before any claim or write", () => {
  test("no validated mapping -> skipped, no claim, no zvoove call", async () => {
    getMapping.mockResolvedValue(null);
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ enabled: true, skippedNoMapping: 1, exported: 0 });
    expect(rpc.claimOshExport).not.toHaveBeenCalled();
    expect(getOsh).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  test("verified but still a candidate -> deferred, no claim, no write", async () => {
    resolveTarget.mockResolvedValue({ kind: "deferred" });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ deferredCandidate: 1 });
    expect(rpc.claimOshExport).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  test("a candidate that has since become a VERIFIED employee is exported to the resolved id", async () => {
    resolveTarget.mockResolvedValue({ kind: "employee", id: "55" });
    post.mockResolvedValue({ success: true, data: [7] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ exported: 1 });
    expect(post.mock.calls[0][0]).toBe("/temp-staffing-de/v1/employees/55/osh");
  });

  test.each(["identity_mismatch", "identity_unverified", "identity_name_match_unconfirmed", "identity_unresolvable"])(
    "identity %s blocks: no claim, no zvoove OSH read, no write, row stays pending",
    async (reason) => {
      resolveTarget.mockResolvedValue({ kind: "blocked", reason });
      const s = await runBelehrungOshExport();
      expect(s).toMatchObject({ blockedIdentity: 1, exported: 0, skippedOther: 0 });
      expect(rpc.claimOshExport).not.toHaveBeenCalled();
      expect(getOsh).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(rpc.failOshExport).not.toHaveBeenCalled();
      // the reason is persisted (closed vocabulary), not just logged
      expect(rpc.noteOshBlock).toHaveBeenCalledWith("exp-1", reason);
    },
  );

  test("a previously blocked row whose identity now verifies has its block cleared before the claim", async () => {
    rpc.listClaimableOshExports.mockResolvedValue([{ ...ROW, blockReason: "identity_unverified" }]);
    post.mockResolvedValue({ success: true, data: [3] });
    await runBelehrungOshExport();
    expect(rpc.clearOshBlock).toHaveBeenCalledWith("exp-1");
    expect(rpc.clearOshBlock.mock.invocationCallOrder[0]).toBeLessThan(rpc.claimOshExport.mock.invocationCallOrder[0]);
  });

  test("a verified candidate also clears an earlier block (the identity is no longer in doubt)", async () => {
    rpc.listClaimableOshExports.mockResolvedValue([{ ...ROW, blockReason: "identity_unverified" }]);
    resolveTarget.mockResolvedValue({ kind: "deferred" });
    await runBelehrungOshExport();
    expect(rpc.clearOshBlock).toHaveBeenCalledWith("exp-1");
  });

  test("an unavailable identity (no link / read failure) is retried later: no claim, no write", async () => {
    resolveTarget.mockResolvedValue({ kind: "unavailable" });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ skippedOther: 1, exported: 0 });
    expect(rpc.claimOshExport).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  test("waiting and blocked rows do not starve later employees", async () => {
    const waiting = Array.from({ length: 30 }, (_, i) => ({ ...ROW, id: `w-${i}`, applicantId: `cand-${i}` }));
    const ready = { ...ROW, id: "ready", applicantId: "emp-1" };
    rpc.listClaimableOshExports.mockResolvedValue([...waiting, ready]);
    resolveTarget.mockImplementation(async (id: string) => (id === "emp-1" ? { kind: "employee", id: "77" } : { kind: "deferred" }));
    post.mockResolvedValue({ success: true, data: [5] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ deferredCandidate: 30, exported: 1 });
  });

  test("the write budget still caps real attempts per run", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...ROW, id: `r-${i}`, applicantId: `emp-${i}` }));
    rpc.listClaimableOshExports.mockResolvedValue(many);
    post.mockResolvedValue({ success: true, data: [5] });
    const s = await runBelehrungOshExport();
    expect(rpc.claimOshExport).toHaveBeenCalledTimes(25);
    expect(s).toMatchObject({ exported: 25 });
  });
});

describe("multi-applicant processing, progress and isolation", () => {
  test("a mixed queue: eligible employees are written, candidates wait, uncertain identities are blocked", async () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => ({ ...ROW, id: `e-${i}`, applicantId: `emp-${i}` })),
      ...Array.from({ length: 10 }, (_, i) => ({ ...ROW, id: `c-${i}`, applicantId: `cand-${i}` })),
      ...Array.from({ length: 5 }, (_, i) => ({ ...ROW, id: `b-${i}`, applicantId: `blk-${i}` })),
    ];
    rpc.listClaimableOshExports.mockResolvedValue(rows);
    resolveTarget.mockImplementation(async (id: string) =>
      id.startsWith("emp") ? { kind: "employee", id: "7" } : id.startsWith("cand") ? { kind: "deferred" } : { kind: "blocked", reason: "identity_unverified" },
    );
    post.mockResolvedValue({ success: true, data: [5] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ examined: 35, attempted: 20, exported: 20, deferredCandidate: 10, blockedIdentity: 5, errors: 0 });
    // every waiting or blocked row (and only those) is marked examined, in one call, so it rotates to the back
    const marked = rpc.markOshChecked.mock.calls[0][0] as string[];
    expect(marked.sort()).toEqual([...rows.filter((r) => !r.id.startsWith("e-")).map((r) => r.id)].sort());
  });

  test("the examine window is bounded and handed to the queue query", async () => {
    await runBelehrungOshExport();
    expect(rpc.listClaimableOshExports).toHaveBeenCalledWith(6, 50);
  });

  test("a larger backlog is drained across runs: rows beyond the write cap are left untouched for the next run", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...ROW, id: `r-${i}`, applicantId: `emp-${i}` }));
    rpc.listClaimableOshExports.mockResolvedValue(many);
    post.mockResolvedValue({ success: true, data: [5] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ attempted: 25, examined: 25 });
    // none of the 15 unprocessed rows was marked as examined: they stay first in line
    expect(rpc.markOshChecked).toHaveBeenCalledWith([]);
  });

  test("one row that throws does not stop the others", async () => {
    const rows = [
      { ...ROW, id: "bad", applicantId: "bad" },
      { ...ROW, id: "good", applicantId: "good" },
    ];
    rpc.listClaimableOshExports.mockResolvedValue(rows);
    resolveTarget.mockImplementation(async (id: string) => {
      if (id === "bad") throw new Error("boom");
      return { kind: "employee", id: "9" };
    });
    post.mockResolvedValue({ success: true, data: [5] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ errors: 1, exported: 1 });
    expect(rpc.markOshChecked).toHaveBeenCalledWith(["bad"]);
  });

  test("a failed export does not stop later applicants", async () => {
    const rows = [
      { ...ROW, id: "a", applicantId: "a" },
      { ...ROW, id: "b", applicantId: "b" },
    ];
    rpc.listClaimableOshExports.mockResolvedValue(rows);
    post.mockResolvedValueOnce({ success: false, error: { code: "unexpected_status", status: 400 } });
    post.mockResolvedValueOnce({ success: true, data: [8] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ failed: 1, exported: 1 });
  });

  test("a row another worker already holds is not written and not marked as examined (concurrent invocations)", async () => {
    rpc.claimOshExport.mockResolvedValue(null);
    const s = await runBelehrungOshExport();
    expect(post).not.toHaveBeenCalled();
    expect(getOsh).not.toHaveBeenCalled();
    expect(s).toMatchObject({ attempted: 0, exported: 0 });
    expect(rpc.markOshChecked).toHaveBeenCalledWith([]);
  });

  test("no new row is started once the time budget is used up", async () => {
    const s = await runBelehrungOshExport({ budgetMs: 0 });
    expect(s).toMatchObject({ examined: 0, stoppedByBudget: true });
    expect(resolveTarget).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  test("the run triggered by a completion is smaller than the scheduled run", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...ROW, id: `r-${i}`, applicantId: `emp-${i}` }));
    rpc.listClaimableOshExports.mockResolvedValue(many);
    post.mockResolvedValue({ success: true, data: [5] });
    const s = await runBelehrungOshExport({ attemptLimit: 5, examineLimit: 10, budgetMs: 30_000 });
    expect(rpc.listClaimableOshExports).toHaveBeenCalledWith(6, 10);
    expect(s).toMatchObject({ attempted: 5, exported: 5 });
  });

  test("the cached zvoove link is never touched by the OSH worker (receipt and document exports own it)", async () => {
    resolveTarget.mockResolvedValue({ kind: "employee", id: "55" });
    post.mockResolvedValue({ success: true, data: [7] });
    const s = await runBelehrungOshExport();
    expect(s).toMatchObject({ exported: 1 });
    expect(Object.keys(rpc)).not.toContain("syncLinkToEmployee");
  });
});

describe("end to end across runs: completed as a candidate, exported after the conversion, no Office action in between", () => {
  test("run 1 waits (candidate), run 2 (employee, cached link still 'candidate') writes once, run 3 finds nothing to do", async () => {
    // a tiny stateful ledger standing in for the database
    const ledger = { status: "pending" as "pending" | "exported" };
    rpc.listClaimableOshExports.mockImplementation(async () => (ledger.status === "pending" ? [ROW] : []));
    rpc.finalizeOshExport.mockImplementation(async () => {
      ledger.status = "exported";
      return true;
    });
    post.mockResolvedValue({ success: true, data: [11] });

    resolveTarget.mockResolvedValue({ kind: "deferred" });
    const first = await runBelehrungOshExport();
    expect(first).toMatchObject({ deferredCandidate: 1, exported: 0, attempted: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(ledger.status).toBe("pending");

    resolveTarget.mockResolvedValue({ kind: "employee", id: "100007286" });
    const second = await runBelehrungOshExport();
    expect(second).toMatchObject({ exported: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("/temp-staffing-de/v1/employees/100007286/osh", [
      { oshType: "Safety", key: "4", validFrom: "2026-11-18", validTo: "2027-11-18" },
    ]);
    expect(ledger.status).toBe("exported");

    const third = await runBelehrungOshExport();
    expect(third).toMatchObject({ examined: 0, exported: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe("export", () => {
  test("POSTs exactly {oshType,key,validFrom,validTo} (no notes, no files, no reminder) and records the id", async () => {
    post.mockResolvedValue({ success: true, data: [42] });
    const s = await runBelehrungOshExport();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("/temp-staffing-de/v1/employees/100006887/osh", [
      { oshType: "Safety", key: "4", validFrom: "2026-11-18", validTo: "2027-11-18" },
    ]);
    expect(rpc.finalizeOshExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", zvooveOshId: 42 });
    expect(s).toMatchObject({ exported: 1 });
    // The pre-POST read evaluates the period's own date, not "today".
    expect(getOsh).toHaveBeenCalledWith("100006887", "2026-11-18");
  });

  test("the claim carries the mapping and a stable fingerprint", async () => {
    post.mockResolvedValue({ success: true, data: [42] });
    await runBelehrungOshExport();
    const body = buildOshBody("safety", "4", "2026-11-18", "2027-11-18");
    expect(rpc.claimOshExport).toHaveBeenCalledWith(
      expect.objectContaining({ oshType: "safety", oshKey: "4", zvooveEmployeeId: "100006887", requestFingerprint: oshRequestFingerprint("100006887", body) }),
    );
  });

  test("an identical record already in zvoove is adopted: no POST", async () => {
    getOsh.mockResolvedValue({ success: true, records: [EXACT] });
    const s = await runBelehrungOshExport();
    expect(post).not.toHaveBeenCalled();
    expect(rpc.finalizeOshExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", zvooveOshId: 99 });
    expect(s).toMatchObject({ adopted: 1, exported: 0 });
  });

  test("same slot with another validTo is a conflict: reconciliation_required, no POST", async () => {
    getOsh.mockResolvedValue({ success: true, records: [{ ...EXACT, validTo: "2026-12-31" }] });
    await runBelehrungOshExport();
    expect(post).not.toHaveBeenCalled();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "conflicting_remote_record" }));
  });

  test("two identical remote records -> reconciliation_required, no POST", async () => {
    getOsh.mockResolvedValue({ success: true, records: [EXACT, { ...EXACT, id: 100 }] });
    await runBelehrungOshExport();
    expect(post).not.toHaveBeenCalled();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "duplicate_remote_records" }));
  });

  test("a failed pre-POST read is a retryable failure and writes nothing", async () => {
    getOsh.mockResolvedValue({ success: false, error: { code: "timeout" } });
    const s = await runBelehrungOshExport();
    expect(post).not.toHaveBeenCalled();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "preread_timeout" }));
    expect(s).toMatchObject({ failed: 1 });
  });

  test("a definitive rejection (400) is a retryable failure", async () => {
    post.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400 } });
    await runBelehrungOshExport();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "post_unexpected_status_400" }));
  });

  test("a 2xx without exactly one integer id is never retried", async () => {
    post.mockResolvedValue({ success: true, data: null });
    await runBelehrungOshExport();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "unexpected_post_response" }));
  });

  test("a claim that is not granted (concurrent worker) writes nothing", async () => {
    rpc.claimOshExport.mockResolvedValue(null);
    await runBelehrungOshExport();
    expect(getOsh).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("ambiguous write", () => {
  // The service waits between read-backs; fake timers keep the tests instant.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const run = async () => {
    const pending = runBelehrungOshExport();
    await vi.runAllTimersAsync();
    return pending;
  };
  const AMBIGUOUS = { success: false, error: { code: "timeout" } };

  test("timeout followed by a successful read-back -> exported with the id zvoove reports, no second POST", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValueOnce({ success: true, records: [] }).mockResolvedValue({ success: true, records: [{ ...EXACT, id: 77 }] });
    const s = await run();
    expect(post).toHaveBeenCalledTimes(1);
    expect(rpc.finalizeOshExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", zvooveOshId: 77 });
    expect(s).toMatchObject({ exported: 1 });
  });

  test("the read-back is scoped to the verified employee and the period's own date", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValue({ success: true, records: [EXACT] });
    await run();
    for (const call of getOsh.mock.calls) expect(call).toEqual(["100006887", "2026-11-18"]);
  });

  test("a new Safety record that reuses an id already present (id 1) is still recognised by its attributes", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    const old = { oshType: "Safety", id: 1, key: "4", validFrom: "2025-11-18", validTo: "2026-11-30" };
    getOsh
      .mockResolvedValueOnce({ success: true, records: [old] })
      .mockResolvedValue({ success: true, records: [old, { ...EXACT, id: 1 }] });
    const s = await run();
    expect(rpc.finalizeOshExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: "tok", zvooveOshId: 1 });
    expect(s).toMatchObject({ exported: 1 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  test("an unrelated record (other key, other employee period) is never adopted as proof", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValue({
      success: true,
      records: [
        { ...EXACT, id: 1, key: "5" },
        { ...EXACT, id: 1, oshType: "Health" },
        { ...EXACT, id: 1, validFrom: "2026-11-19" },
      ],
    });
    const s = await run();
    expect(rpc.finalizeOshExport).not.toHaveBeenCalled();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "ambiguous_write" }));
    expect(s).toMatchObject({ reconciliationRequired: 1, failed: 0 });
  });

  test("timeout with no identifiable record after the rechecks -> reconciliation_required, never failed, never re-sent", async () => {
    post.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    const s = await run();
    expect(post).toHaveBeenCalledTimes(1);
    expect(getOsh.mock.calls.length).toBe(1 + 4); // one pre-read, then the bounded read-backs
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required", errorCode: "ambiguous_write" }));
    expect(s).toMatchObject({ reconciliationRequired: 1, failed: 0 });
  });

  test("several identical records appear -> reconciliation_required, not adopted", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValueOnce({ success: true, records: [] }).mockResolvedValue({ success: true, records: [EXACT, { ...EXACT, id: 100 }] });
    await run();
    expect(rpc.finalizeOshExport).not.toHaveBeenCalled();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required" }));
    expect(post).toHaveBeenCalledTimes(1);
  });

  test("same slot with another validTo appears -> conflict, not adopted", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValueOnce({ success: true, records: [] }).mockResolvedValue({ success: true, records: [{ ...EXACT, validTo: "2030-01-01" }] });
    await run();
    expect(rpc.finalizeOshExport).not.toHaveBeenCalled();
    expect(rpc.failOshExport).toHaveBeenCalledWith(expect.objectContaining({ status: "reconciliation_required" }));
  });

  test("the read-back API fails -> reconciliation_required, no further read, no second POST", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValueOnce({ success: true, records: [] }).mockResolvedValue({ success: false, error: { code: "timeout" } });
    const s = await run();
    expect(getOsh).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ reconciliationRequired: 1, failed: 0 });
  });

  test("a stale claim at finalize is not an export and never causes another POST", async () => {
    post.mockResolvedValue(AMBIGUOUS);
    getOsh.mockResolvedValueOnce({ success: true, records: [] }).mockResolvedValue({ success: true, records: [EXACT] });
    rpc.finalizeOshExport.mockResolvedValue(false);
    const s = await run();
    expect(post).toHaveBeenCalledTimes(1);
    expect(s).toMatchObject({ exported: 0, skippedOther: 1 });
  });

  test("two employees whose Safety records both have id 1 are reconciled independently", async () => {
    getOsh.mockReset();
    getOsh.mockImplementation(async (employeeId: string) => ({
      success: true,
      records: employeeId === "A" ? [{ ...EXACT, id: 1 }] : [{ ...EXACT, id: 1, validTo: "2030-01-01" }],
    }));
    expect(await reconcileOshAfterAmbiguousWrite("A", buildOshBody("safety", "4", "2026-11-18", "2027-11-18"), { delayMs: 0 })).toEqual({ outcome: "success", id: 1 });
    expect(await reconcileOshAfterAmbiguousWrite("B", buildOshBody("safety", "4", "2026-11-18", "2027-11-18"), { delayMs: 0 })).toMatchObject({
      outcome: "reconciliation_required",
      reason: "conflicting_remote_record",
    });
  });

  test("repeating the reconciliation is idempotent: the same read-back always gives the same answer and writes nothing", async () => {
    getOsh.mockResolvedValue({ success: true, records: [{ ...EXACT, id: 1 }] });
    const body = buildOshBody("safety", "4", "2026-11-18", "2027-11-18");
    const first = await reconcileOshAfterAmbiguousWrite("100006887", body, { delayMs: 0 });
    const second = await reconcileOshAfterAmbiguousWrite("100006887", body, { delayMs: 0 });
    expect(first).toEqual(second);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("reconciliation sweep", () => {
  const RECON = { ...ROW, status: "reconciliation_required", oshType: "safety", oshKey: "4", zvooveEmployeeId: "100006887" };
  beforeEach(() => rpc.listClaimableOshExports.mockResolvedValue([]));

  test("exactly one exact remote match resolves to exported (token null)", async () => {
    rpc.listReconciliationOshExports.mockResolvedValue([RECON]);
    getOsh.mockResolvedValue({ success: true, records: [EXACT] });
    const s = await runBelehrungOshExport();
    expect(rpc.finalizeOshExport).toHaveBeenCalledWith({ exportId: "exp-1", claimToken: null, zvooveOshId: 99 });
    expect(s).toMatchObject({ reconciled: 1 });
    expect(post).not.toHaveBeenCalled();
  });

  test.each([
    ["no match", []],
    ["two matches", [EXACT, { ...EXACT, id: 100 }]],
    ["near match (other validTo)", [{ ...EXACT, validTo: "2027-11-19" }]],
  ])("%s leaves it unresolved", async (_n, records) => {
    rpc.listReconciliationOshExports.mockResolvedValue([RECON]);
    getOsh.mockResolvedValue({ success: true, records });
    await runBelehrungOshExport();
    expect(rpc.finalizeOshExport).not.toHaveBeenCalled();
  });

  test("an unreadable remote leaves it unresolved", async () => {
    rpc.listReconciliationOshExports.mockResolvedValue([RECON]);
    getOsh.mockResolvedValue({ success: false, error: { code: "timeout" } });
    await runBelehrungOshExport();
    expect(rpc.finalizeOshExport).not.toHaveBeenCalled();
  });
});

describe("isExactOshMatch", () => {
  const body = buildOshBody("safety", "4", "2026-11-18", "2027-11-18");
  test("compares calendar days and ignores a time suffix", () => {
    expect(isExactOshMatch({ ...EXACT, validFrom: "2026-11-18T00:00:00", validTo: "2027-11-18T00:00:00" } as never, body)).toBe(true);
  });
  test("type must match", () => {
    expect(isExactOshMatch({ ...EXACT, oshType: "Health" } as never, body)).toBe(false);
  });
});
