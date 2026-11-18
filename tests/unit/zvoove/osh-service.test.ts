import { beforeEach, describe, expect, test, vi } from "vitest";
import { getZvooveEmployeeOsh, getZvooveOshCatalog } from "@/lib/zvoove/osh-service";

vi.mock("server-only", () => ({}));

const zvooveGetMock = vi.fn();
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: (...args: unknown[]) => zvooveGetMock(...args),
}));

beforeEach(() => zvooveGetMock.mockReset());

describe("getZvooveOshCatalog", () => {
  test("GETs the catalog without a filter by default", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: [] });
    await getZvooveOshCatalog();
    expect(zvooveGetMock).toHaveBeenCalledWith("/temp-staffing-de/v1/employees/osh-catalog");
  });

  test("passes the API's own oshType spelling", async () => {
    zvooveGetMock.mockResolvedValue({ success: true, data: [] });
    await getZvooveOshCatalog("safety");
    await getZvooveOshCatalog("health");
    expect(zvooveGetMock).toHaveBeenNthCalledWith(1, "/temp-staffing-de/v1/employees/osh-catalog?oshType=Safety");
    expect(zvooveGetMock).toHaveBeenNthCalledWith(2, "/temp-staffing-de/v1/employees/osh-catalog?oshType=Health");
  });

  test("returns validated entries", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: [{ key: "4", name: "Sicherheit", oshType: "Safety" }],
    });
    expect(await getZvooveOshCatalog("safety")).toEqual({
      success: true,
      entries: [{ key: "4", name: "Sicherheit", oshType: "Safety" }],
    });
  });

  test("propagates transport errors and reports a malformed body as invalid_response", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: false, error: { code: "timeout" } });
    expect(await getZvooveOshCatalog()).toEqual({ success: false, error: { code: "timeout" } });
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: { nope: true } });
    expect(await getZvooveOshCatalog()).toEqual({ success: false, error: { code: "invalid_response" } });
  });
});

describe("getZvooveEmployeeOsh", () => {
  test("GETs the employee's OSH records, with validOn when given", async () => {
    zvooveGetMock.mockResolvedValue({ success: true, data: [] });
    await getZvooveEmployeeOsh("100006887");
    await getZvooveEmployeeOsh("100006887", "2026-11-18");
    expect(zvooveGetMock).toHaveBeenNthCalledWith(1, "/temp-staffing-de/v1/employees/100006887/osh");
    expect(zvooveGetMock).toHaveBeenNthCalledWith(2, "/temp-staffing-de/v1/employees/100006887/osh?validOn=2026-11-18");
  });

  test("parses records and tolerates null validTo", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: [{ oshType: "Safety", id: 7, key: "4", name: "x", validFrom: "2026-11-18", validTo: null, reminder: null }],
    });
    const result = await getZvooveEmployeeOsh("1");
    expect(result.success && result.records[0]).toMatchObject({ id: 7, key: "4", validTo: null });
  });

  test("refuses a non-numeric id without calling zvoove (no path injection)", async () => {
    expect(await getZvooveEmployeeOsh("1/../2")).toEqual({ success: false, error: { code: "invalid_response" } });
    expect(zvooveGetMock).not.toHaveBeenCalled();
  });
});
