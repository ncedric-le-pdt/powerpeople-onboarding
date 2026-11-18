import { beforeEach, describe, expect, test, vi } from "vitest";
import { getValidatedOshMapping, validateAndStoreOshMapping } from "@/lib/zvoove/outbound/osh-mapping";

vi.mock("server-only", () => ({}));

const catalogMock = vi.fn();
vi.mock("@/lib/zvoove/osh-service", () => ({ getZvooveOshCatalog: (...a: unknown[]) => catalogMock(...a) }));

const maybeSingle = vi.fn();
const rpc = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle }) }) }),
    rpc,
  }),
}));

beforeEach(() => {
  catalogMock.mockReset();
  maybeSingle.mockReset();
  rpc.mockReset();
});

describe("getValidatedOshMapping", () => {
  test("no row (the default) -> null", async () => {
    maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    expect(await getValidatedOshMapping("sicherheit")).toBeNull();
  });

  test("read failure fails closed", async () => {
    maybeSingle.mockResolvedValueOnce({ data: null, error: { code: "XX000" } });
    expect(await getValidatedOshMapping("sicherheit")).toBe("error");
  });

  test("maps a stored row", async () => {
    maybeSingle.mockResolvedValueOnce({
      data: { training: "sicherheit", osh_type: "safety", osh_key: "4", catalog_name: "N", validated_at: "t", validated_by: "u" },
      error: null,
    });
    expect(await getValidatedOshMapping("sicherheit")).toEqual({
      training: "sicherheit", oshType: "safety", key: "4", catalogName: "N", validatedAt: "t", validatedBy: "u",
    });
  });
});

describe("validateAndStoreOshMapping", () => {
  const input = { training: "sicherheit", oshType: "safety", key: "4", validatedBy: "owner" } as const;

  test("stores the catalog's own name when the exact entry exists", async () => {
    catalogMock.mockResolvedValueOnce({ success: true, entries: [{ key: "4", name: "Catalog Name", oshType: "Safety" }] });
    rpc.mockResolvedValueOnce({ error: null });
    expect(await validateAndStoreOshMapping(input)).toEqual({ success: true });
    expect(rpc).toHaveBeenCalledWith("internal_belehrung_osh_mapping_validate", {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "Catalog Name", p_validated_by: "owner",
    });
  });

  test("a key absent from the catalog (or of the other type) is never stored", async () => {
    catalogMock.mockResolvedValue({ success: true, entries: [{ key: "4", name: "N", oshType: "Health" }, { key: "5", name: "M", oshType: "Safety" }] });
    expect(await validateAndStoreOshMapping(input)).toEqual({ success: false, reason: "not_in_catalog" });
    expect(rpc).not.toHaveBeenCalled();
  });

  test("an unreadable catalog stores nothing", async () => {
    catalogMock.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });
    expect(await validateAndStoreOshMapping(input)).toMatchObject({ success: false, reason: "catalog_unreadable" });
    expect(rpc).not.toHaveBeenCalled();
  });
});
