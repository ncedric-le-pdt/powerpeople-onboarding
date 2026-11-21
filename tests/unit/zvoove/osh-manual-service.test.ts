import { beforeEach, describe, expect, test, vi } from "vitest";
import { executeManualOshExport, previewManualOshExport, OSH_MANUAL_MAX } from "@/lib/zvoove/outbound/osh-manual-service";

vi.mock("server-only", () => ({}));

const exportRow = vi.fn();
const reconcileRow = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-export-service", () => ({
  exportOshRow: (...a: unknown[]) => exportRow(...a),
  reconcileOshRow: (...a: unknown[]) => reconcileRow(...a),
  newOshRunSummary: () => ({ enabled: true }),
  OSH_MAX_AUTOMATIC_ATTEMPTS: 5,
}));
const rpc = { authorize: vi.fn(), listByIds: vi.fn(), record: vi.fn(), listOffice: vi.fn() };
vi.mock("@/lib/zvoove/outbound/osh-export-rpc", () => ({
  authorizeOshExportIds: (...a: unknown[]) => rpc.authorize(...a),
  listOshExportsByIds: (...a: unknown[]) => rpc.listByIds(...a),
  recordOshManualEvent: (...a: unknown[]) => rpc.record(...a),
  listOfficeOshExports: (...a: unknown[]) => rpc.listOffice(...a),
}));
const mapping = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-mapping", () => ({ getValidatedOshMapping: (...a: unknown[]) => mapping(...a) }));
const resolveTarget = vi.fn();
vi.mock("@/lib/zvoove/outbound/verified-employee-resolver", () => ({ resolveVerifiedEmployee: (...a: unknown[]) => resolveTarget(...a) }));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: id(n), applicantId: `app-${n}`, training: "sicherheit", validFrom: "2026-11-18", validTo: "2027-11-18",
  status: "pending", oshType: null, oshKey: null, zvooveEmployeeId: null, zvooveOshId: null, attempts: 0, blockReason: null, ...over,
});
const MANNHEIM = "Mannheim";
const run = (ids: string[], over: Record<string, unknown> = {}) =>
  executeManualOshExport({ branch: MANNHEIM, actorUserId: "user-1", exportIds: ids, confirmed: true, ...over } as Parameters<typeof executeManualOshExport>[0]);

function ledger(rows: ReturnType<typeof row>[], authorized?: string[]) {
  rpc.authorize.mockResolvedValue(new Set(authorized ?? rows.map((r) => r.id)));
  rpc.listByIds.mockImplementation(async (ids: string[]) => rows.filter((r) => ids.includes(r.id)));
}

beforeEach(() => {
  vi.stubEnv("BELEHRUNGEN_OSH_EXPORT_ENABLED", "true");
  [exportRow, reconcileRow, mapping, resolveTarget, ...Object.values(rpc)].forEach((m) => m.mockReset());
  rpc.record.mockResolvedValue(true);
  exportRow.mockResolvedValue({ attempted: true, outcome: "exported" });
  reconcileRow.mockResolvedValue("reconciled");
  mapping.mockResolvedValue({ oshType: "safety", key: "4" });
  resolveTarget.mockResolvedValue({ kind: "employee", id: "100" });
});

describe("invalid requests (nothing is read or sent)", () => {
  test.each([
    ["not confirmed", [id(1)], { confirmed: false }],
    ["empty", [], {}],
    ["malformed id", ["nope"], {}],
    [`more than ${OSH_MANUAL_MAX}`, Array.from({ length: OSH_MANUAL_MAX + 1 }, (_, i) => id(i + 1)), {}],
  ])("%s", async (_name, ids, over) => {
    expect(await run(ids as string[], over)).toEqual({ status: "invalid_request" });
    expect(rpc.authorize).not.toHaveBeenCalled();
    expect(exportRow).not.toHaveBeenCalled();
  });

  test("duplicate ids are processed once", async () => {
    ledger([row(1)]);
    const r = await run([id(1), id(1).toUpperCase()]);
    expect(r).toMatchObject({ status: "done" });
    expect(exportRow).toHaveBeenCalledTimes(1);
  });
});

describe("gate", () => {
  test("a closed gate stops a manual run exactly like the timer: nothing read, nothing audited", async () => {
    vi.stubEnv("BELEHRUNGEN_OSH_EXPORT_ENABLED", "");
    expect(await run([id(1)])).toEqual({ status: "gate_closed" });
    expect(rpc.authorize).not.toHaveBeenCalled();
    expect(exportRow).not.toHaveBeenCalled();
    expect(rpc.record).not.toHaveBeenCalled();
  });
});

describe("branch isolation", () => {
  test("an id the branch may not see is reported as not found and never exported or audited", async () => {
    ledger([row(1), row(2)], [id(1)]);
    const r = await run([id(1), id(2)]);
    expect(r).toMatchObject({ status: "done" });
    if (r.status !== "done") throw new Error();
    expect(r.results.map((x) => x.outcome)).toEqual(["exported", "not_found"]);
    expect(exportRow).toHaveBeenCalledTimes(1);
    expect(rpc.record).toHaveBeenCalledTimes(1);
    expect(rpc.authorize).toHaveBeenCalledWith(MANNHEIM, [id(1), id(2)]);
  });

  test("an authorization failure is an error, not a silent skip", async () => {
    rpc.authorize.mockResolvedValue("error");
    expect(await run([id(1)])).toEqual({ status: "error" });
    expect(exportRow).not.toHaveBeenCalled();
  });
});

describe("what a manual request may do", () => {
  test("reconciliation_required is NEVER re-sent: only the read-only reconcile runs", async () => {
    ledger([row(1, { status: "reconciliation_required" })]);
    const r = await run([id(1)]);
    expect(exportRow).not.toHaveBeenCalled();
    expect(reconcileRow).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ results: [{ action: "reconcile", outcome: "reconciled" }] });
  });

  test("an unresolved reconciliation stays unchanged", async () => {
    ledger([row(1, { status: "reconciliation_required" })]);
    reconcileRow.mockResolvedValue("unchanged");
    expect(await run([id(1)])).toMatchObject({ results: [{ outcome: "unchanged" }] });
  });

  test.each(["exported", "in_flight"])("%s is not eligible and never touched", async (status) => {
    ledger([row(1, { status })]);
    const r = await run([id(1)]);
    expect(exportRow).not.toHaveBeenCalled();
    expect(reconcileRow).not.toHaveBeenCalled();
    expect(r).toMatchObject({ results: [{ outcome: "not_eligible", audited: true }] });
  });

  test("a pending row goes through the shared exporter with the normal attempt limit", async () => {
    ledger([row(1)]);
    await run([id(1)]);
    expect(exportRow).toHaveBeenCalledWith(expect.objectContaining({ id: id(1) }), expect.anything(), { maxAttempts: 5 });
  });

  test("a failed row whose automatic attempts are used up may be retried manually (limit raised past its attempts)", async () => {
    ledger([row(1, { status: "failed", attempts: 5 })]);
    await run([id(1)]);
    expect(exportRow).toHaveBeenCalledWith(expect.anything(), expect.anything(), { maxAttempts: 6 });
  });

  test("identity is never bypassed: a blocked identity yields blocked_identity and the exporter alone decides", async () => {
    ledger([row(1)]);
    exportRow.mockResolvedValue({ attempted: false, outcome: "blocked_identity" });
    expect(await run([id(1)])).toMatchObject({ results: [{ outcome: "blocked_identity" }] });
  });
});

describe("batch reporting and audit", () => {
  test("partial failure: one outcome per record, every record audited under one batch id by the verified actor", async () => {
    ledger([row(1), row(2), row(3), row(4, { status: "exported" })]);
    exportRow
      .mockResolvedValueOnce({ attempted: true, outcome: "exported" })
      .mockResolvedValueOnce({ attempted: true, outcome: "failed" })
      .mockResolvedValueOnce({ attempted: true, outcome: "reconciliation_required" });
    const r = await run([id(1), id(2), id(3), id(4)]);
    if (r.status !== "done") throw new Error();
    expect(r.results.map((x) => x.outcome)).toEqual(["exported", "failed", "reconciliation_required", "not_eligible"]);
    expect(rpc.record).toHaveBeenCalledTimes(4);
    const batchIds = new Set(rpc.record.mock.calls.map((c) => (c[0] as { batchId: string }).batchId));
    expect(batchIds).toEqual(new Set([r.batchId]));
    expect(rpc.record.mock.calls[0][0]).toMatchObject({ actorOfficeUserId: "user-1", branch: MANNHEIM, action: "export", outcome: "exported" });
  });

  test("a failed audit write is reported per record (the outcome itself still stands)", async () => {
    ledger([row(1)]);
    rpc.record.mockResolvedValue(false);
    expect(await run([id(1)])).toMatchObject({ results: [{ outcome: "exported", audited: false }] });
  });
});

describe("preview (read-only)", () => {
  test("classifies every record and never writes, claims or audits", async () => {
    ledger([
      row(1),
      row(2, { status: "failed", attempts: 5 }),
      row(3, { status: "reconciliation_required" }),
      row(4, { status: "exported" }),
      row(5),
      row(6),
      row(7),
    ]);
    resolveTarget
      .mockResolvedValueOnce({ kind: "employee", id: "1" })
      .mockResolvedValueOnce({ kind: "employee", id: "2" })
      .mockResolvedValueOnce({ kind: "deferred" })
      .mockResolvedValueOnce({ kind: "blocked", reason: "identity_mismatch" })
      .mockResolvedValueOnce({ kind: "unavailable" });
    const p = await previewManualOshExport(MANNHEIM, [id(1), id(2), id(3), id(4), id(5), id(6), id(7)]);
    if (typeof p === "string") throw new Error(p);
    expect(p.gateOpen).toBe(true);
    expect(p.rows.map((r) => r.state)).toEqual(["eligible", "eligible", "reconcile", "exported", "waiting_for_employee", "blocked_identity", "identity_unavailable"]);
    expect(p.rows[1].automaticAttemptsExhausted).toBe(true);
    expect(p.rows[5].blockReason).toBe("identity_mismatch");
    expect(exportRow).not.toHaveBeenCalled();
    expect(reconcileRow).not.toHaveBeenCalled();
    expect(rpc.record).not.toHaveBeenCalled();
  });

  test("no mapping is reported as such and no identity read happens", async () => {
    ledger([row(1)]);
    mapping.mockResolvedValue(null);
    const p = await previewManualOshExport(MANNHEIM, [id(1)]);
    if (typeof p === "string") throw new Error(p);
    expect(p.rows[0].state).toBe("no_mapping");
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  test("preview reports the gate and treats a foreign id as not found", async () => {
    vi.stubEnv("BELEHRUNGEN_OSH_EXPORT_ENABLED", "");
    ledger([row(1)], []);
    const p = await previewManualOshExport(MANNHEIM, [id(1)]);
    if (typeof p === "string") throw new Error(p);
    expect(p.gateOpen).toBe(false);
    expect(p.rows[0].state).toBe("not_found");
  });

  test("invalid input is rejected", async () => {
    expect(await previewManualOshExport(MANNHEIM, ["x"])).toBe("invalid_request");
  });
});
