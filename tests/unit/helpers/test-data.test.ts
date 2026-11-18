import { describe, expect, test, vi } from "vitest";
import type { Pool } from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { TestApplicantTracker } from "../../helpers/test-data";

// The receipt clean-up lists each applicant's private PDF folder after the delete: nothing there.
const storageClient = {
  storage: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ error: null }) }) },
} as unknown as SupabaseClient;

// Only the applicant DELETE attempts are scripted (and counted): the receipt clean-up queries that
// run before it (Einreichungsnachweis storage paths / export evidence) are answered with nothing.
function fakePool(outcomes: Array<"ok" | { code: string }>): { pool: Pool; query: ReturnType<typeof vi.fn> } {
  const deletes = vi.fn();
  for (const outcome of outcomes) {
    if (outcome === "ok") {
      deletes.mockResolvedValueOnce({ rows: [] });
    } else {
      deletes.mockRejectedValueOnce(Object.assign(new Error(`pg ${outcome.code}`), { code: outcome.code }));
    }
  }
  const query = vi.fn((sql: string, params?: unknown[]) =>
    sql.includes("delete from public.applicants") ? deletes(sql, params) : Promise.resolve({ rows: [] }),
  );
  // The completion-document delete (BEL-P3) runs on a pooled connection with triggers off.
  const connection = { query: vi.fn(() => Promise.resolve({ rows: [] })), release: vi.fn() };
  const pool = { query, connect: vi.fn(() => Promise.resolve(connection)) } as unknown as Pool;
  return { pool, query: deletes };
}

describe("TestApplicantTracker.cleanup — applicant delete", () => {
  test("a deadlock victim delete is retried and then succeeds", async () => {
    const { pool, query } = fakePool([{ code: "40P01" }, "ok"]);
    const tracker = new TestApplicantTracker();
    tracker.track("a1");

    await expect(tracker.cleanup(storageClient, pool)).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][1]).toEqual([["a1"]]);
  });

  test("a deadlock on every attempt still fails cleanup loudly after 3 attempts", async () => {
    const { pool, query } = fakePool([{ code: "40P01" }, { code: "40P01" }, { code: "40P01" }]);
    const tracker = new TestApplicantTracker();
    tracker.track("a1");

    await expect(tracker.cleanup(storageClient, pool)).rejects.toBeInstanceOf(AggregateError);
    expect(query).toHaveBeenCalledTimes(3);
  });

  test("any other error is not retried and fails cleanup", async () => {
    const { pool, query } = fakePool([{ code: "23503" }]);
    const tracker = new TestApplicantTracker();
    tracker.track("a1");

    await expect(tracker.cleanup(storageClient, pool)).rejects.toBeInstanceOf(AggregateError);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
