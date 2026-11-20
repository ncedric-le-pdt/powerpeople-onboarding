import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getLohnBelehrungenCounts,
  listLohnBelehrungInvitations,
  listLohnBelehrungOshProblems,
  listLohnBelehrungWaiting,
  listLohnBelehrungen,
} from "@/lib/lohn/belehrungen-service";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));

beforeEach(() => {
  rpcMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const SUMMARY = {
  count_exportiert: 1, count_geschickt: 2, count_noch_offen: 3, count_abgegeben: 4,
  count_einladungen: 5, count_wartet_auf_mitarbeiter: 6, count_osh_fehler: 7,
};

describe("Lohn Belehrungen service", () => {
  test("the summary is scoped by the Lohn user id alone (no branch can be passed)", async () => {
    rpcMock.mockResolvedValue({ data: [SUMMARY], error: null });
    await expect(getLohnBelehrungenCounts("lohn-1")).resolves.toEqual({
      counts: { exportiert: 1, geschickt: 2, noch_offen: 3, abgegeben: 4 },
      monitor: { einladungen: 5, wartet_auf_mitarbeiter: 6, osh_fehler: 7 },
    });
    expect(rpcMock).toHaveBeenCalledWith("lohn_get_belehrungen_summary", { p_lohn_user_id: "lohn-1" });
  });

  test("the card list calls the read-only Lohn RPC with view, page and page size, never a branch", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });
    await listLohnBelehrungen("lohn-1", "abgegeben", 3);
    expect(rpcMock).toHaveBeenCalledWith("lohn_list_belehrungen", {
      p_lohn_user_id: "lohn-1", p_view: "abgegeben", p_page: 3, p_page_size: 25,
    });
  });

  test.each([
    ["a summary RPC error", () => getLohnBelehrungenCounts("lohn-1"), { data: null, error: { code: "42501" } }],
    ["a malformed summary", () => getLohnBelehrungenCounts("lohn-1"), { data: [], error: null }],
    ["a card list RPC error", () => listLohnBelehrungen("lohn-1", "exportiert", 1), { data: null, error: { code: "XX000" } }],
    ["a malformed card list", () => listLohnBelehrungen("lohn-1", "exportiert", 1), { data: [{ items: "x" }], error: null }],
  ])("%s throws a generic error (never zeros or an empty list)", async (_label, call, response) => {
    rpcMock.mockResolvedValue(response);
    await expect(call()).rejects.toThrow(/Failed to (load|list) lohn Belehrungen/);
  });

  test.each([
    ["einladungen", listLohnBelehrungInvitations],
    ["wartet_auf_mitarbeiter", listLohnBelehrungWaiting],
    ["osh_fehler", listLohnBelehrungOshProblems],
  ] as const)("%s: ok result and explicit error state", async (view, load) => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });
    await expect(load("lohn-1", 2)).resolves.toEqual({ status: "ok", result: { items: [], totalCount: 0, page: 2, pageSize: 25 } });
    expect(rpcMock).toHaveBeenCalledWith("lohn_list_belehrungen", {
      p_lohn_user_id: "lohn-1", p_view: view, p_page: 2, p_page_size: 25,
    });

    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(load("lohn-1", 1)).resolves.toEqual({ status: "error" });
  });

  test("the service exposes only reads: no function in it can write", async () => {
    const exported = await import("@/lib/lohn/belehrungen-service");
    expect(Object.keys(exported).sort()).toEqual([
      "getLohnBelehrungenCounts",
      "listLohnBelehrungInvitations",
      "listLohnBelehrungOshProblems",
      "listLohnBelehrungWaiting",
      "listLohnBelehrungen",
    ]);
    // Every RPC it can reach is a read-only getter/lister.
    for (const call of rpcMock.mock.calls) expect(call[0]).toMatch(/^lohn_(get|list)_/);
  });
});
