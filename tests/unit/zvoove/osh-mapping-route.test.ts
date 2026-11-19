import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const catalog = vi.fn();
const overview = vi.fn();
const propose = vi.fn();
const approve = vi.fn();
const revoke = vi.fn();
vi.mock("@/lib/zvoove/osh-service", () => ({ getZvooveOshCatalog: (...a: unknown[]) => catalog(...a) }));
vi.mock("@/lib/zvoove/outbound/osh-mapping", () => ({
  getOshMappingOverview: (...a: unknown[]) => overview(...a),
  proposeOshMapping: (...a: unknown[]) => propose(...a),
  approveOshMapping: (...a: unknown[]) => approve(...a),
  revokeOshMapping: (...a: unknown[]) => revoke(...a),
}));

import { GET, POST } from "@/app/api/internal/belehrung-osh-mapping/route";

const SECRET = "operator-secret-value";
const URL_BASE = "http://127.0.0.1:3000/api/internal/belehrung-osh-mapping";
const auth = { Authorization: `Bearer ${SECRET}` };
const post = (body: unknown, headers: Record<string, string> = auth) =>
  POST(new Request(URL_BASE, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
const get = (query = "", headers: Record<string, string> = auth) => GET(new Request(`${URL_BASE}${query}`, { headers }));

const PROPOSAL = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

beforeEach(() => {
  [catalog, overview, propose, approve, revoke].forEach((m) => m.mockReset());
  overview.mockResolvedValue({ mappings: [], events: [] });
  process.env.BELEHRUNGEN_OSH_OPERATOR_SECRET = SECRET;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("access", () => {
  test("without a configured secret the route is closed (503) and does nothing", async () => {
    delete process.env.BELEHRUNGEN_OSH_OPERATOR_SECRET;
    expect((await get()).status).toBe(503);
    expect((await post({ action: "revoke" })).status).toBe(503);
    expect(overview).not.toHaveBeenCalled();
  });

  test.each([
    ["no header", {}],
    ["wrong secret", { Authorization: "Bearer nope" }],
    ["the cron secret of another route", { Authorization: "Bearer cron-secret" }],
    ["not a bearer scheme", { Authorization: SECRET }],
  ])("%s -> 401 and nothing is read or written", async (_name, headers) => {
    expect((await get("", headers)).status).toBe(401);
    expect((await get("?catalog=safety", headers)).status).toBe(401);
    expect((await post({ action: "revoke", training: "sicherheit", revokedBy: "o", reason: "r" }, headers)).status).toBe(401);
    for (const m of [catalog, overview, propose, approve, revoke]) expect(m).not.toHaveBeenCalled();
  });

  test("responses are never cached", async () => {
    expect((await get()).headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET", () => {
  test("without ?catalog it shows mappings and audit trail and never calls zvoove", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mappings: [], events: [] });
    expect(catalog).not.toHaveBeenCalled();
  });

  test("?catalog=safety reads the live catalog (read-only) and returns key, name and type only", async () => {
    catalog.mockResolvedValueOnce({ success: true, entries: [{ key: "A", name: "Alpha", oshType: "Safety" }] });
    const body = await (await get("?catalog=safety")).json();
    expect(catalog).toHaveBeenCalledWith("safety");
    expect(body.catalog).toEqual([{ oshType: "Safety", key: "A", name: "Alpha" }]);
  });

  test("an unknown catalog type is rejected without a zvoove call; an unreadable catalog is a 502", async () => {
    expect((await get("?catalog=other")).status).toBe(400);
    expect(catalog).not.toHaveBeenCalled();
    catalog.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });
    const res = await get("?catalog=health");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "The zvoove catalog could not be read.", code: "timeout" });
  });

  test("a failing overview read is a 500", async () => {
    overview.mockResolvedValueOnce("error");
    expect((await get()).status).toBe(500);
  });
});

describe("POST", () => {
  test("propose returns the exact sentence to approve", async () => {
    propose.mockResolvedValueOnce({ success: true, proposalId: PROPOSAL, catalogName: "Alpha", statement: "Ich genehmige ..." });
    const res = await post({ action: "propose", training: "sicherheit", oshType: "safety", key: "A", proposedBy: " Owner " });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ proposalId: PROPOSAL, catalogName: "Alpha", statement: "Ich genehmige ..." });
    expect(propose).toHaveBeenCalledWith({ training: "sicherheit", oshType: "safety", key: "A", proposedBy: "Owner" });
  });

  test("a key that is not in the catalog is a 422, an unreadable catalog a 502", async () => {
    propose.mockResolvedValueOnce({ success: false, reason: "not_in_catalog" });
    expect((await post({ action: "propose", training: "sicherheit", oshType: "safety", key: "Z", proposedBy: "o" })).status).toBe(422);
    propose.mockResolvedValueOnce({ success: false, reason: "catalog_unreadable", error: { code: "timeout" } });
    expect((await post({ action: "propose", training: "sicherheit", oshType: "safety", key: "A", proposedBy: "o" })).status).toBe(502);
  });

  test("approve forwards the statement unchanged; refusals are conflicts, not successes", async () => {
    approve.mockResolvedValueOnce({ success: true, outcome: "approved", eventId: "ev" });
    const ok = await post({ action: "approve", proposalId: PROPOSAL, approvedBy: "Approver", statement: "exact sentence" });
    expect(await ok.json()).toEqual({ outcome: "approved", eventId: "ev" });
    expect(approve).toHaveBeenCalledWith({ proposalId: PROPOSAL, approvedBy: "Approver", statement: "exact sentence" });

    for (const [reason, status] of [["statement_mismatch", 409], ["catalog_changed", 409], ["superseded", 409], ["mapping_active", 409], ["unknown_proposal", 404], ["store_failed", 500]] as const) {
      approve.mockResolvedValueOnce({ success: false, reason });
      expect((await post({ action: "approve", proposalId: PROPOSAL, approvedBy: "a", statement: "s" })).status, reason).toBe(status);
    }
  });

  test("revoke needs a reason", async () => {
    revoke.mockResolvedValueOnce({ success: true, revoked: true });
    expect(await (await post({ action: "revoke", training: "folgebelehrung", revokedBy: "Owner", reason: "wrong key" })).json()).toEqual({ revoked: true });
    expect((await post({ action: "revoke", training: "folgebelehrung", revokedBy: "Owner", reason: "  " })).status).toBe(400);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["not JSON", "{nope"],
    ["unknown action", { action: "delete" }],
    ["unknown field", { action: "revoke", training: "sicherheit", revokedBy: "o", reason: "r", extra: 1 }],
    ["bad training", { action: "propose", training: "x", oshType: "safety", key: "A", proposedBy: "o" }],
    ["bad type", { action: "propose", training: "sicherheit", oshType: "other", key: "A", proposedBy: "o" }],
    ["key too long", { action: "propose", training: "sicherheit", oshType: "safety", key: "12345678901", proposedBy: "o" }],
    ["proposal id not a uuid", { action: "approve", proposalId: "1", approvedBy: "o", statement: "s" }],
    ["missing approver", { action: "approve", proposalId: PROPOSAL, statement: "s" }],
  ])("invalid request (%s) is a 400 and reaches nothing", async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    for (const m of [propose, approve, revoke]) expect(m).not.toHaveBeenCalled();
  });

  test("an oversized body is refused", async () => {
    expect((await post("x".repeat(5000))).status).toBe(413);
  });
});
