import { beforeEach, describe, expect, test, vi } from "vitest";

const { list, verify } = vi.hoisted(() => ({ list: vi.fn(), verify: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/lohn/review-service", () => ({
  listLohnReviews: list,
  isLohnReviewState: (s: string) => ["exported", "recent", "completed"].includes(s),
  LOHN_DASHBOARD_LIST_SIZE: 5,
  LOHN_LIST_PAGE_SIZE: 25,
  parseLohnSearch: (v: string | undefined) => (v ? v : null),
}));
vi.mock("@/lib/lohn/session", () => ({ verifyLohnSession: verify }));

import { findLohnMatches } from "@/lib/lohn/find-sources";
import { GET } from "@/app/api/lohn/find/route";

const item = (id: string, first: string, pn?: string) => ({ applicantId: id, firstName: first, lastName: "Z", personalnummer: pn ?? null });

beforeEach(() => {
  list.mockReset();
  verify.mockReset();
});

describe("Lohn find sources", () => {
  test("matches by the Lohn search (name or Personalnummer) with the page in the unfiltered table", async () => {
    const all = Array.from({ length: 60 }, (_, i) => item(`l${i}`, `Anna${i}`, `10${i}`));
    list.mockImplementation(async (_u: string, _s: string, page: number, size: number, search: string | null) => {
      const rows = search ? all.filter((r) => r.personalnummer!.includes(search) || r.firstName.toLowerCase().includes(search.toLowerCase())) : all;
      return { items: rows.slice((page - 1) * size, page * size), totalCount: rows.length, page, pageSize: size };
    });
    const result = await findLohnMatches("lohn-exported", "user-1", "1055", null);
    expect(result.matches.map((m) => [m.id, m.page])).toEqual([["l55", 3]]); // by Personalnummer, page 3 of 25
    expect(list).toHaveBeenCalledWith("user-1", "exported", 1, 100, null);
  });

  test("an active table filter limits the displayed rows", async () => {
    list.mockResolvedValue({ items: [item("a", "Mia")], totalCount: 1, page: 1, pageSize: 100 });
    await findLohnMatches("lohn-completed", "user-1", "mi", "m");
    expect(list.mock.calls.map((c) => [c[1], c[4]])).toContainEqual(["completed", "m"]);
    expect(list.mock.calls.map((c) => [c[1], c[4]])).toContainEqual(["completed", "mi"]);
  });

  test("the dashboard searches the rows it shows", async () => {
    list.mockImplementation(async (_u: string, state: string, _p: number, size: number, search: string | null) => ({
      items: (state === "exported" ? [item("e1", "Mara"), item("e2", "Zoe")] : [item("c1", "Marc")]).filter((r) => !search || r.firstName.toLowerCase().includes(search)),
      totalCount: 2,
      page: 1,
      pageSize: size,
    }));
    const result = await findLohnMatches("lohn-dashboard", "user-1", "mar", null);
    expect(result.matches.map((m) => m.id).sort()).toEqual(["c1", "e1"]);
  });
});

describe("GET /api/lohn/find", () => {
  const req = (qs: string) => new Request(`http://localhost/api/lohn/find?${qs}`);
  test("requires a Lohn session (an Office user is not one)", async () => {
    verify.mockResolvedValue({ valid: false });
    expect((await GET(req("source=lohn-exported&term=an"))).status).toBe(401);
    expect(list).not.toHaveBeenCalled();
  });
  test("unknown sources and empty terms", async () => {
    verify.mockResolvedValue({ valid: true, userId: "u" });
    expect((await GET(req("source=office&term=an"))).status).toBe(400);
    expect(await (await GET(req("source=lohn-exported&term=%20"))).json()).toEqual({ matches: [], total: 0, truncated: false });
  });
  test("the caller comes from the session only", async () => {
    verify.mockResolvedValue({ valid: true, userId: "session-user" });
    list.mockResolvedValue({ items: [], totalCount: 0, page: 1, pageSize: 100 });
    await GET(req("source=lohn-recent&term=an&userId=attacker"));
    expect(list.mock.calls.every((c) => c[0] === "session-user")).toBe(true);
  });
});
