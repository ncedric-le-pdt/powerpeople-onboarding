import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
const selectMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: (...a: unknown[]) => rpcMock(...a), from: () => ({ select: () => selectMock() }) }),
}));

import { GET, POST } from "@/app/api/internal/belehrung-pe-policy/route";
import { POST as RUN } from "@/app/api/internal/belehrung-pe-export/run/route";

const runExport = vi.fn();
vi.mock("@/lib/zvoove/outbound/pe-export-service", () => ({ runBelehrungPeExport: () => runExport() }));

const req = (secret: string | null, init: RequestInit = {}) =>
  new Request("http://127.0.0.1/x", { ...init, headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), "content-type": "application/json" } });

beforeEach(() => {
  rpcMock.mockReset();
  selectMock.mockReset();
  runExport.mockReset();
  vi.stubEnv("BELEHRUNGEN_PE_OPERATOR_SECRET", "op-secret");
  vi.stubEnv("BELEHRUNGEN_PE_CRON_SECRET", "cron-secret");
  vi.stubEnv("BELEHRUNGEN_PE_EXPORT_ENABLED", "");
});

describe("policy route", () => {
  test("is not configured without its secret, and refuses a wrong or missing one", async () => {
    vi.stubEnv("BELEHRUNGEN_PE_OPERATOR_SECRET", "");
    expect((await GET(req("op-secret"))).status).toBe(503);
    vi.stubEnv("BELEHRUNGEN_PE_OPERATOR_SECRET", "op-secret");
    expect((await GET(req(null))).status).toBe(401);
    expect((await GET(req("cron-secret"))).status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("GET reports the gate, the policy and ledger counts, and writes nothing", async () => {
    rpcMock.mockResolvedValue({ data: [{ cutoff_at: "2026-12-01T06:00:00Z", category_id: null }], error: null });
    selectMock.mockResolvedValue({ data: [{ status: "pending" }, { status: "pending" }, { status: "exported" }], error: null });
    const res = await GET(req("op-secret"));
    expect(await res.json()).toEqual({ exportEnabled: false, policy: { cutoffAt: "2026-12-01T06:00:00Z", categoryId: null, destinationKind: null }, counts: { pending: 2, exported: 1 } });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock.mock.calls[0][0]).toBe("internal_belehrung_pe_policy");
  });

  test("POST set_cutoff and approve_destination call only their audited functions", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "set_cutoff", cutoff: "2026-12-01T06:00:00Z", by: "A", statement: "s" }) }));
    expect(rpcMock.mock.calls[0]).toEqual(["internal_belehrung_pe_set_cutoff", { p_cutoff: "2026-12-01T06:00:00.000Z", p_actor: "A", p_statement: "s" }]);
    await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "approve_destination", kind: "pe", category: "PERS", by: "A", statement: "s" }) }));
    expect(rpcMock.mock.calls[2]).toEqual(["internal_belehrung_pe_approve_destination", { p_kind: "pe", p_category: "PERS", p_actor: "A", p_statement: "s" }]);
  });

  test("approve_destination needs a kind of exactly pe or si (nothing reaches the database otherwise)", async () => {
    rpcMock.mockClear();
    for (const kind of [undefined, "", "PE", "employee", "pe "]) {
      const res = await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "approve_destination", kind, category: "PERS", by: "A", statement: "s" }) }));
      expect(res.status).toBe(400);
    }
    expect(rpcMock).not.toHaveBeenCalled();
    rpcMock.mockResolvedValue({ data: null, error: null });
    await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "approve_destination", kind: "si", category: "SI_CAT", by: "A", statement: "s" }) }));
    expect(rpcMock.mock.calls[0][1]).toMatchObject({ p_kind: "si", p_category: "SI_CAT" });
  });

  test("a mismatching statement or a refused cutoff is a 422; bad input is a 400", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0011" } });
    const res = await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "set_cutoff", cutoff: "2026-12-01T06:00:00Z", by: "A", statement: "x" }) }));
    expect(res.status).toBe(422);
    expect((await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "set_cutoff", cutoff: "nonsense", by: "A", statement: "x" }) }))).status).toBe(400);
    expect((await POST(req("op-secret", { method: "POST", body: JSON.stringify({ action: "nope", by: "A", statement: "x" }) }))).status).toBe(400);
  });
});

describe("export run route", () => {
  test("needs its own cron secret; the operator secret does not open it", async () => {
    expect((await RUN(req("op-secret", { method: "POST" }))).status).toBe(401);
    expect((await RUN(req(null, { method: "POST" }))).status).toBe(401);
    vi.stubEnv("BELEHRUNGEN_PE_CRON_SECRET", "");
    expect((await RUN(req("cron-secret", { method: "POST" }))).status).toBe(503);
    expect(runExport).not.toHaveBeenCalled();
  });

  test("with the cron secret it runs the job and returns the summary (gate-off summary by default)", async () => {
    runExport.mockResolvedValue({ enabled: false });
    const res = await RUN(req("cron-secret", { method: "POST" }));
    expect(await res.json()).toEqual({ enabled: false });
  });
});
