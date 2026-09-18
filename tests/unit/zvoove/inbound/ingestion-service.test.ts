import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runZvooveInboundIngestion } from "@/lib/zvoove/inbound/ingestion-service";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const getPageMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/changelog-service", () => ({
  getZvooveCandidateChangelogPage: (...args: unknown[]) => getPageMock(...args),
}));

function page(overrides: {
  pageNumber?: number;
  totalPages?: number;
  entries?: Array<{ candidateId: number; status: string }>;
}) {
  return {
    success: true as const,
    page: {
      metadata: {
        pageNumber: overrides.pageNumber ?? 1,
        pageSize: 20,
        totalPages: overrides.totalPages ?? 1,
        totalRecords: (overrides.entries ?? []).length,
      },
      data: (overrides.entries ?? []).map((e) => ({ ...e, lastEditDate: "2026-06-11T09:19:22.980Z" })),
    },
  };
}

describe("runZvooveInboundIngestion", () => {
  const FIXED_NOW = new Date("2026-06-11T10:00:00.000Z");

  // Every steady-state test below models a checkpoint whose first
  // window already completed at some point before the events under
  // test — a fixed, arbitrary, clearly-non-null value, distinct from
  // any last_confirmed_to used in these tests so it can never be
  // mistaken for one. Explicit on every mock: see the T8B Part 2
  // fail-open investigation for why this must never be left to
  // accidentally-`undefined` defaults.
  const STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT = "2026-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    rpcMock.mockReset();
    getPageMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("not_activated: lease acquire returns P0002 — no further calls made", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002", message: "not activated" } });

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "not_activated" });
    expect(getPageMock).not.toHaveBeenCalled();
  });

  test("lease_busy: acquire returns an empty row set", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "lease_busy" });
    expect(getPageMock).not.toHaveBeenCalled();
  });

  test("computes the window as last_confirmed_to minus the overlap, to now()", async () => {
    const lastConfirmedTo = "2026-06-11T09:00:00.000Z";
    rpcMock
      .mockResolvedValueOnce({
        data: [
          {
            ingestion_claim_token: "token-a",
            last_confirmed_to: lastConfirmedTo,
            initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
          },
        ],
        error: null,
      })
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null });
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    await runZvooveInboundIngestion();

    const [params] = getPageMock.mock.calls[0] as [{ from: string; to: string; pageNumber: number }];
    expect(params.from).toBe("2026-06-11T08:55:00.000Z"); // 5-minute overlap
    expect(params.to).toBe(FIXED_NOW.toISOString());
    expect(params.pageNumber).toBe(1);
  });

  test("initial_window_completed_at NULL: the window starts exactly at last_confirmed_to, with no overlap subtracted", async () => {
    const lastConfirmedTo = "2026-06-11T09:00:00.000Z";
    rpcMock
      .mockResolvedValueOnce({
        data: [{ ingestion_claim_token: "token-a", last_confirmed_to: lastConfirmedTo, initial_window_completed_at: null }],
        error: null,
      })
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null });
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    await runZvooveInboundIngestion();

    const [params] = getPageMock.mock.calls[0] as [{ from: string; to: string }];
    expect(params.from).toBe(lastConfirmedTo); // no overlap — see T8B Part 2
  });

  // T8B Part 2 fail-open investigation: initial_window_completed_at is
  // safety-critical (NULL vs. a valid timestamp decides whether the
  // overlap-subtraction branch runs), so an unexpected shape — the
  // property missing/undefined, or present but not null/a valid
  // date-parseable string — must fail closed, never silently fall
  // through to either phase. In particular, a bare `undefined` (e.g.
  // from a stale PostgREST schema cache still serving the pre-migration
  // three-column shape) must NOT be treated as "steady-state, overlap
  // is safe".
  test("initial_window_completed_at missing from the response (undefined): fails closed, no changelog request, lease released", async () => {
    rpcMock
      .mockResolvedValueOnce({
        data: [{ ingestion_claim_token: "token-a", last_confirmed_to: "2026-06-11T09:00:00.000Z" }], // no initial_window_completed_at key at all
        error: null,
      })
      .mockResolvedValueOnce({ data: true, error: null }); // release

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "invalid_lease_shape", pagesRead: 0 });
    expect(getPageMock).not.toHaveBeenCalled();
    const releaseCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_release_ingestion_lease");
    expect(releaseCall?.[1]).toEqual({ p_token: "token-a" });
  });

  test("initial_window_completed_at malformed (not null, not a valid timestamp): fails closed, no changelog request", async () => {
    rpcMock
      .mockResolvedValueOnce({
        data: [
          {
            ingestion_claim_token: "token-a",
            last_confirmed_to: "2026-06-11T09:00:00.000Z",
            initial_window_completed_at: "not-a-real-timestamp",
          },
        ],
        error: null,
      })
      .mockResolvedValueOnce({ data: true, error: null }); // release

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "invalid_lease_shape", pagesRead: 0 });
    expect(getPageMock).not.toHaveBeenCalled();
  });

  test("only 'Inserted' entries are discovered — Updated/Deleted/etc. are filtered out", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: null, error: null }) // discover call 1
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
    getPageMock.mockResolvedValueOnce(
      page({
        entries: [
          { candidateId: 1, status: "Inserted" },
          { candidateId: 2, status: "Updated" },
          { candidateId: 3, status: "Deleted" },
        ],
      }),
    );

    const result = await runZvooveInboundIngestion();

    expect(result).toMatchObject({ outcome: "completed", discovered: 1 });
    const discoverCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_discover_candidate");
    expect(discoverCall?.[1]).toEqual({ p_ingestion_claim_token: "token-a", p_zvoove_resource_id: "1" });
  });

  test("a candidate that is Inserted and then Updated within the same window is still discovered exactly once, from its Inserted entry", async () => {
    // Simulates what OnlyLatestPerCandidate=false actually returns: both
    // of candidate 1's changelog entries for this window, not just its
    // latest ("Updated") one. Before the fix, OnlyLatestPerCandidate=true
    // would have collapsed this down to only the "Updated" entry,
    // silently hiding the "Inserted" event entirely.
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: null, error: null }) // discover call for candidate 1's Inserted entry
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
    getPageMock.mockResolvedValueOnce(
      page({
        entries: [
          { candidateId: 1, status: "Inserted" },
          { candidateId: 1, status: "Updated" },
        ],
      }),
    );

    const result = await runZvooveInboundIngestion();

    expect(result).toMatchObject({ outcome: "completed", discovered: 1 });
    const discoverCalls = rpcMock.mock.calls.filter((c) => c[0] === "zvoove_inbound_discover_candidate");
    expect(discoverCalls).toHaveLength(1);
    expect(discoverCalls[0][1]).toEqual({ p_ingestion_claim_token: "token-a", p_zvoove_resource_id: "1" });
  });

  test("pages through every page before advancing the checkpoint", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: null, error: null }) // discover, page 1
      .mockResolvedValueOnce({ data: null, error: null }) // discover, page 2
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
    getPageMock
      .mockResolvedValueOnce(page({ pageNumber: 1, totalPages: 2, entries: [{ candidateId: 1, status: "Inserted" }] }))
      .mockResolvedValueOnce(page({ pageNumber: 2, totalPages: 2, entries: [{ candidateId: 2, status: "Inserted" }] }));

    const result = await runZvooveInboundIngestion();

    expect(getPageMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ outcome: "completed", pagesRead: 2, discovered: 2 });
    const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
    expect(advanceCall).toBeDefined();
  });

  test("a page fetch failure aborts without advancing the checkpoint, and releases the lease", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: true, error: null }); // release
    getPageMock.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "server_error", pagesRead: 0 });
    const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
    expect(advanceCall).toBeUndefined();
    const releaseCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_release_ingestion_lease");
    expect(releaseCall?.[1]).toEqual({ p_token: "token-a" });
  });

  test("a discover error (e.g. superseded lease) aborts without advancing the checkpoint", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0003", message: "lease no longer valid" } }) // discover fails
      .mockResolvedValueOnce({ data: true, error: null }); // release
    getPageMock.mockResolvedValueOnce(page({ entries: [{ candidateId: 1, status: "Inserted" }] }));

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "P0003", pagesRead: 1 });
    const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
    expect(advanceCall).toBeUndefined();
  });

  test("a superseded lease at advance time (empty result, no error) is reported as failed, not thrown", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: [], error: null }); // advance returns empty
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "lease_superseded", pagesRead: 1 });
  });

  test("no call ever sends LastId (correctness never depends on it)", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{
        ingestion_claim_token: "token-a",
        last_confirmed_to: "2026-06-11T09:00:00.000Z",
        initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
      }], error: null })
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null });
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    await runZvooveInboundIngestion();

    for (const call of getPageMock.mock.calls) {
      expect(call[0]).not.toHaveProperty("lastId");
      expect(call[0]).not.toHaveProperty("LastId");
    }
  });
});
