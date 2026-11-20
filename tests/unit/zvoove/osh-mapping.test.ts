import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  approvalStatement,
  approveOshMapping,
  getOshMappingOverview,
  getValidatedOshMapping,
  oshCatalogEntryHash,
  proposeOshMapping,
  revokeOshMapping,
} from "@/lib/zvoove/outbound/osh-mapping";

vi.mock("server-only", () => ({}));

const catalogMock = vi.fn();
vi.mock("@/lib/zvoove/osh-service", () => ({ getZvooveOshCatalog: (...a: unknown[]) => catalogMock(...a) }));

// A minimal chainable query: every filter returns the same builder, awaiting or maybeSingle() yields `result`.
let result: { data: unknown; error: unknown };
const rpc = vi.fn();
function builder() {
  const b: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order", "limit"]) b[m] = () => b;
  b.maybeSingle = async () => result;
  b.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return b;
}
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: () => builder(), rpc }) }));

beforeEach(() => {
  catalogMock.mockReset();
  rpc.mockReset();
  result = { data: null, error: null };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

const row = (over: Record<string, unknown> = {}) => ({
  training: "sicherheit", osh_type: "safety", osh_key: "K1", catalog_name: "N", validated_at: "t", validated_by: "u",
  approval_event_id: "e1", ...over,
});
const entries = (...e: { key: string; name: string; oshType?: string }[]) => ({ success: true, entries: e });

describe("getValidatedOshMapping", () => {
  test("no row (the default) -> null", async () => {
    expect(await getValidatedOshMapping("sicherheit")).toBeNull();
  });

  test("read failure fails closed", async () => {
    result = { data: null, error: { code: "XX000" } };
    expect(await getValidatedOshMapping("sicherheit")).toBe("error");
  });

  test("maps an approved row", async () => {
    result = { data: row(), error: null };
    expect(await getValidatedOshMapping("sicherheit")).toEqual({
      training: "sicherheit", oshType: "safety", key: "K1", catalogName: "N", validatedAt: "t", validatedBy: "u",
    });
  });

  test("a row without an approval event is NOT a mapping (never exported)", async () => {
    result = { data: row({ approval_event_id: null }), error: null };
    expect(await getValidatedOshMapping("sicherheit")).toBeNull();
  });
});

describe("approval statement and entry hash", () => {
  test("the sentence the database expects, character for character", () => {
    expect(approvalStatement("folgebelehrung", "health", "X9", "Katalogname")).toBe(
      "Ich genehmige die Zuordnung folgebelehrung -> health X9 (Katalogname)",
    );
  });

  test("the hash is stable and depends on type, key and name", () => {
    const base = { oshType: "safety", key: "K1", name: "N" } as const;
    expect(oshCatalogEntryHash(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(oshCatalogEntryHash(base)).toBe(oshCatalogEntryHash({ ...base }));
    for (const changed of [{ oshType: "health" }, { key: "K2" }, { name: "M" }] as const) {
      expect(oshCatalogEntryHash({ ...base, ...changed })).not.toBe(oshCatalogEntryHash(base));
    }
  });
});

describe("proposeOshMapping", () => {
  const input = { training: "sicherheit", oshType: "safety", key: "K1", proposedBy: "Owner" } as const;

  test("records the catalog's own name and hash, activates nothing, and returns the sentence to approve", async () => {
    catalogMock.mockResolvedValueOnce(entries({ key: "K1", name: "Catalog Name", oshType: "Safety" }));
    rpc.mockResolvedValueOnce({ data: "11111111-1111-1111-1111-111111111111", error: null });
    const out = await proposeOshMapping(input);
    expect(out).toEqual({
      success: true,
      proposalId: "11111111-1111-1111-1111-111111111111",
      catalogName: "Catalog Name",
      statement: "Ich genehmige die Zuordnung sicherheit -> safety K1 (Catalog Name)",
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("belehrung_osh_mapping_propose", {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "K1", p_catalog_name: "Catalog Name",
      p_catalog_entry_sha256: oshCatalogEntryHash({ oshType: "safety", key: "K1", name: "Catalog Name" }), p_actor: "Owner",
    });
  });

  test("a key that is not in the catalog (or only under the other type) is never proposed", async () => {
    catalogMock.mockResolvedValue(entries({ key: "K1", name: "N", oshType: "Health" }, { key: "K5", name: "M", oshType: "Safety" }));
    expect(await proposeOshMapping(input)).toEqual({ success: false, reason: "not_in_catalog" });
    expect(rpc).not.toHaveBeenCalled();
  });

  test("an ambiguous key (two catalog entries) is never proposed", async () => {
    catalogMock.mockResolvedValue(entries({ key: "K1", name: "A", oshType: "Safety" }, { key: "K1", name: "B", oshType: "Safety" }));
    expect(await proposeOshMapping(input)).toEqual({ success: false, reason: "not_in_catalog" });
    expect(rpc).not.toHaveBeenCalled();
  });

  test("an unreadable catalog records nothing", async () => {
    catalogMock.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });
    expect(await proposeOshMapping(input)).toMatchObject({ success: false, reason: "catalog_unreadable" });
    expect(rpc).not.toHaveBeenCalled();
  });

  test("a storage failure is reported, not hidden", async () => {
    catalogMock.mockResolvedValueOnce(entries({ key: "K1", name: "N", oshType: "Safety" }));
    rpc.mockResolvedValueOnce({ data: null, error: { code: "XX000" } });
    expect(await proposeOshMapping(input)).toEqual({ success: false, reason: "store_failed" });
  });
});

describe("approveOshMapping", () => {
  const input = { proposalId: "11111111-1111-1111-1111-111111111111", approvedBy: "Approver", statement: "S" };
  const proposal = { osh_type: "safety", osh_key: "K1", catalog_name: "N", catalog_entry_sha256: "h" };

  test("re-reads the catalog and hands the live entry plus the sentence to the database", async () => {
    result = { data: proposal, error: null };
    catalogMock.mockResolvedValueOnce(entries({ key: "K1", name: "N", oshType: "Safety" }));
    rpc.mockResolvedValueOnce({ data: { outcome: "approved", event_id: "ev" }, error: null });
    expect(await approveOshMapping(input)).toEqual({ success: true, outcome: "approved", eventId: "ev" });
    expect(catalogMock).toHaveBeenCalledWith("safety");
    expect(rpc).toHaveBeenCalledWith("belehrung_osh_mapping_approve", {
      p_proposal_id: input.proposalId, p_approver: "Approver", p_statement: "S", p_catalog_name: "N",
      p_catalog_entry_sha256: oshCatalogEntryHash({ oshType: "safety", key: "K1", name: "N" }),
    });
  });

  test("an unknown proposal is refused before any catalog call", async () => {
    expect(await approveOshMapping(input)).toEqual({ success: false, reason: "unknown_proposal" });
    expect(catalogMock).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  test("an entry that disappeared or was renamed in zvoove since the proposal is refused, nothing is written", async () => {
    result = { data: proposal, error: null };
    catalogMock.mockResolvedValueOnce(entries({ key: "K9", name: "N", oshType: "Safety" }));
    expect(await approveOshMapping(input)).toEqual({ success: false, reason: "catalog_changed" });
    expect(rpc).not.toHaveBeenCalled();
  });

  test("an unreadable catalog approves nothing", async () => {
    result = { data: proposal, error: null };
    catalogMock.mockResolvedValueOnce({ success: false, error: { code: "network_error" } });
    expect(await approveOshMapping(input)).toMatchObject({ success: false, reason: "catalog_unreadable" });
    expect(rpc).not.toHaveBeenCalled();
  });

  test.each([
    ["P0011", "statement_mismatch"],
    ["P0007", "catalog_changed"],
    ["P0008", "superseded"],
    ["P0009", "mapping_active"],
    ["P0002", "unknown_proposal"],
    ["P0004", "invalid"],
    ["XX000", "store_failed"],
  ])("database error %s -> %s", async (code, reason) => {
    result = { data: proposal, error: null };
    catalogMock.mockResolvedValueOnce(entries({ key: "K1", name: "N", oshType: "Safety" }));
    rpc.mockResolvedValueOnce({ data: null, error: { code } });
    expect(await approveOshMapping(input)).toEqual({ success: false, reason });
  });

  test("approving again reports the first approval", async () => {
    result = { data: proposal, error: null };
    catalogMock.mockResolvedValueOnce(entries({ key: "K1", name: "N", oshType: "Safety" }));
    rpc.mockResolvedValueOnce({ data: { outcome: "already_approved", event_id: "ev" }, error: null });
    expect(await approveOshMapping(input)).toEqual({ success: true, outcome: "already_approved", eventId: "ev" });
  });
});

describe("revokeOshMapping and the overview", () => {
  test("revoke passes who and why and reports whether a mapping existed", async () => {
    rpc.mockResolvedValueOnce({ data: true, error: null });
    expect(await revokeOshMapping({ training: "sicherheit", revokedBy: "Owner", reason: "wrong key" })).toEqual({ success: true, revoked: true });
    expect(rpc).toHaveBeenCalledWith("belehrung_osh_mapping_revoke", { p_training: "sicherheit", p_actor: "Owner", p_reason: "wrong key" });
    rpc.mockResolvedValueOnce({ data: false, error: null });
    expect(await revokeOshMapping({ training: "sicherheit", revokedBy: "Owner", reason: "x" })).toEqual({ success: true, revoked: false });
    rpc.mockResolvedValueOnce({ data: null, error: { code: "P0004" } });
    expect(await revokeOshMapping({ training: "sicherheit", revokedBy: "Owner", reason: "x" })).toEqual({ success: false, reason: "invalid" });
  });

  test("the overview maps mappings and audit events and fails closed on a read error", async () => {
    result = { data: [row()], error: null };
    const overview = await getOshMappingOverview();
    expect(overview).not.toBe("error");
    expect(overview !== "error" && overview.mappings[0]).toMatchObject({ training: "sicherheit", key: "K1", approvalEventId: "e1" });
    result = { data: null, error: { code: "XX000" } };
    expect(await getOshMappingOverview()).toBe("error");
  });
});
