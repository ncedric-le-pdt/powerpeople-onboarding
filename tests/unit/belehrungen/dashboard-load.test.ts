import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { loadMonitorView } from "@/lib/belehrungen/dashboard-load";

const mapped = { items: [1], totalCount: 1, page: 1, pageSize: 25 };

describe("loadMonitorView", () => {
  test("ok: returns the mapped result", async () => {
    await expect(loadMonitorView("x", async () => ({ data: [], error: null }), () => mapped)).resolves.toEqual({
      status: "ok",
      result: mapped,
    });
  });

  test("an RPC error is an error state (never an empty list) and logs only the code", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const map = vi.fn(() => mapped);
    await expect(loadMonitorView("osh_fehler", async () => ({ data: null, error: { code: "XX000" } }), map)).resolves.toEqual({ status: "error" });
    expect(map).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("Failed to load Belehrungen osh_fehler", { code: "XX000" });
  });

  test("a thrown RPC call is an error state", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      loadMonitorView("x", () => Promise.reject(new Error("network")), () => mapped),
    ).resolves.toEqual({ status: "error" });
  });

  test("a response outside the expected shape/vocabulary is an error state", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      loadMonitorView("x", async () => ({ data: [{ unexpected: true }], error: null }), () => {
        throw new Error("bad shape");
      }),
    ).resolves.toEqual({ status: "error" });
  });
});
