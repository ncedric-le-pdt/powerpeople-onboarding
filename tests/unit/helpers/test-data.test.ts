import { describe, expect, test, vi } from "vitest";
import type { Pool } from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { TestApplicantTracker } from "../../helpers/test-data";

const storageClient = {} as SupabaseClient;

function fakePool(outcomes: Array<"ok" | { code: string }>): { pool: Pool; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn();
  for (const outcome of outcomes) {
    if (outcome === "ok") {
      query.mockResolvedValueOnce({ rows: [] });
    } else {
      query.mockRejectedValueOnce(Object.assign(new Error(`pg ${outcome.code}`), { code: outcome.code }));
    }
  }
  return { pool: { query } as unknown as Pool, query };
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
