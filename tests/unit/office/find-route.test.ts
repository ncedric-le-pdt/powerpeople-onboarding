import { beforeEach, describe, expect, test, vi } from "vitest";

const { verify, findMatches } = vi.hoisted(() => ({ verify: vi.fn(), findMatches: vi.fn() }));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verify }));
vi.mock("@/lib/office/find-sources", () => ({
  isFindSource: (s: string) => ["updates", "archive"].includes(s),
  findMatches,
}));

import { GET } from "@/app/api/office/find/route";

const req = (qs: string) => new Request(`http://localhost/api/office/find?${qs}`);

beforeEach(() => {
  verify.mockReset();
  findMatches.mockReset();
});

describe("GET /api/office/find", () => {
  test("requires a valid Office session", async () => {
    verify.mockResolvedValue({ valid: false });
    expect((await GET(req("source=updates&term=an"))).status).toBe(401);
    expect(findMatches).not.toHaveBeenCalled();
  });
  test("rejects an unknown source", async () => {
    verify.mockResolvedValue({ valid: true, branch: "Mannheim" });
    expect((await GET(req("source=secrets&term=an"))).status).toBe(400);
  });
  test("an empty term answers no matches without touching the database", async () => {
    verify.mockResolvedValue({ valid: true, branch: "Mannheim" });
    const res = await GET(req("source=updates&term=%20%20"));
    expect(await res.json()).toEqual({ matches: [], total: 0, truncated: false });
    expect(findMatches).not.toHaveBeenCalled();
  });
  test("the branch comes from the session only; only whitelisted params pass through", async () => {
    verify.mockResolvedValue({ valid: true, branch: "Mannheim" });
    findMatches.mockResolvedValue({ matches: [{ id: "1", page: 2, label: "Anna" }], total: 1, truncated: false });
    const res = await GET(req("source=archive&term=%20an%20%20na&view=retention&outcome=active&branch=Hannover&evil=1"));
    expect(findMatches).toHaveBeenCalledWith("archive", "Mannheim", "an na", { view: "retention", outcome: "active" });
    expect((await res.json()).matches[0]).toEqual({ id: "1", page: 2, label: "Anna" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  test("a failing source answers a generic 500", async () => {
    verify.mockResolvedValue({ valid: true, branch: "Mannheim" });
    findMatches.mockRejectedValue(new Error("secret detail"));
    const res = await GET(req("source=updates&term=an"));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret detail");
  });
});
