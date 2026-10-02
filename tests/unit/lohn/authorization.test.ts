import { describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkLohnAuthorization } from "@/lib/lohn/authorization";

function clientReturning(result: { data: unknown; error: unknown }) {
  const maybeSingle = vi.fn().mockResolvedValue(result);
  const eq = vi.fn(() => ({ maybeSingle }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));
  return { client: { from } as unknown as SupabaseClient, from, select, eq };
}

describe("checkLohnAuthorization", () => {
  test("queries lohn_users (never office_users) for the given user", async () => {
    const { client, from, select, eq } = clientReturning({
      data: { id: "u1", full_name: "Lena Lohn", branch: "Hannover" },
      error: null,
    });

    const result = await checkLohnAuthorization(client, "u1");

    expect(from).toHaveBeenCalledWith("lohn_users");
    expect(select).toHaveBeenCalledWith("id, full_name, branch");
    expect(eq).toHaveBeenCalledWith("id", "u1");
    expect(result).toEqual({ status: "authorized", userId: "u1", fullName: "Lena Lohn", branch: "Hannover" });
  });

  test("no row means unauthorized — an authenticated account without a lohn_users row gets nothing", async () => {
    const { client } = clientReturning({ data: null, error: null });
    expect(await checkLohnAuthorization(client, "office-only-user")).toEqual({ status: "unauthorized" });
  });

  test("a query failure throws instead of collapsing into a denial", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = clientReturning({ data: null, error: { code: "XX000" } });
    await expect(checkLohnAuthorization(client, "u1")).rejects.toThrow("lohn_users lookup failed");
  });
});
