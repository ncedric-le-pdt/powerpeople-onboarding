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
  DEFAULT_PAGE_SIZE: 20,
}));

// pageNumber defaults to 0 — the server paginates 0-based (confirmed
// live, Ticket T8C). Every helper call below models a page whose own
// echoed metadata is correct-by-default (pageNumber/pageSize matching
// what would actually be requested for that position); tests that need
// to model a metadata *mismatch* override these explicitly.
function page(overrides: {
  pageNumber?: number;
  pageSize?: number;
  totalPages?: number;
  entries?: Array<{ candidateId: number; status: string }>;
}) {
  return {
    success: true as const,
    page: {
      metadata: {
        pageNumber: overrides.pageNumber ?? 0,
        pageSize: overrides.pageSize ?? 20,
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

  function leaseRow(lastConfirmedTo = "2026-06-11T09:00:00.000Z") {
    return {
      data: [
        {
          ingestion_claim_token: "token-a",
          last_confirmed_to: lastConfirmedTo,
          initial_window_completed_at: STEADY_STATE_INITIAL_WINDOW_COMPLETED_AT,
        },
      ],
      error: null,
    };
  }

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

  test("computes the window as last_confirmed_to minus the overlap, to now(), and requests PageNumber=0 first", async () => {
    const lastConfirmedTo = "2026-06-11T09:00:00.000Z";
    rpcMock
      .mockResolvedValueOnce(leaseRow(lastConfirmedTo))
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null });
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    await runZvooveInboundIngestion();

    const [params] = getPageMock.mock.calls[0] as [{ from: string; to: string; pageNumber: number; pageSize: number }];
    expect(params.from).toBe("2026-06-11T08:55:00.000Z"); // 5-minute overlap
    expect(params.to).toBe(FIXED_NOW.toISOString());
    // Ticket T8C: 0-based — the server paginates 0..totalPages-1, never
    // starting at 1. The pre-T8C code sent PageNumber=1 first, which
    // always skipped the true first page's records.
    expect(params.pageNumber).toBe(0);
    expect(params.pageSize).toBe(20);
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
      .mockResolvedValueOnce(leaseRow())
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
      .mockResolvedValueOnce(leaseRow())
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

  describe("pagination (Ticket T8C — 0-based, per-page validation, max-page bound)", () => {
    test("totalPages=1, page 0 empty: succeeds, checkpoint advances", async () => {
      rpcMock
        .mockResolvedValueOnce(leaseRow())
        .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
      getPageMock.mockResolvedValueOnce(page({ entries: [] }));

      const result = await runZvooveInboundIngestion();

      expect(result).toMatchObject({ outcome: "completed", pagesRead: 1, discovered: 0 });
      expect(getPageMock).toHaveBeenCalledTimes(1);
      expect(getPageMock.mock.calls[0][0]).toMatchObject({ pageNumber: 0 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeDefined();
    });

    test("totalPages=1, page 0 short (fewer than PageSize records): succeeds", async () => {
      rpcMock
        .mockResolvedValueOnce(leaseRow())
        .mockResolvedValueOnce({ data: null, error: null }) // discover
        .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
      getPageMock.mockResolvedValueOnce(page({ entries: [{ candidateId: 1, status: "Inserted" }] }));

      const result = await runZvooveInboundIngestion();

      expect(result).toMatchObject({ outcome: "completed", pagesRead: 1, discovered: 1 });
    });

    test("normal three-page sequence requests exactly 0, 1, 2 — never 3", async () => {
      rpcMock
        .mockResolvedValueOnce(leaseRow())
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 0
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 1
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 2
        .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
      getPageMock
        .mockResolvedValueOnce(page({ pageNumber: 0, totalPages: 3, entries: [{ candidateId: 1, status: "Inserted" }] }))
        .mockResolvedValueOnce(page({ pageNumber: 1, totalPages: 3, entries: [{ candidateId: 2, status: "Inserted" }] }))
        .mockResolvedValueOnce(page({ pageNumber: 2, totalPages: 3, entries: [{ candidateId: 3, status: "Inserted" }] }));

      const result = await runZvooveInboundIngestion();

      expect(getPageMock).toHaveBeenCalledTimes(3);
      const requestedPageNumbers = getPageMock.mock.calls.map((c) => (c[0] as { pageNumber: number }).pageNumber);
      expect(requestedPageNumbers).toEqual([0, 1, 2]);
      expect(result).toMatchObject({ outcome: "completed", pagesRead: 3, discovered: 3 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeDefined();
    });

    test("final short page (last of several pages has fewer records): succeeds", async () => {
      rpcMock
        .mockResolvedValueOnce(leaseRow())
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 0's one entry (page 1 is empty — no discover call)
        .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
      getPageMock
        .mockResolvedValueOnce(page({ pageNumber: 0, totalPages: 2, entries: [{ candidateId: 1, status: "Inserted" }] }))
        .mockResolvedValueOnce(page({ pageNumber: 1, totalPages: 2, entries: [] })); // short/empty final page

      const result = await runZvooveInboundIngestion();

      expect(result).toMatchObject({ outcome: "completed", pagesRead: 2, discovered: 1 });
    });

    test("requested PageNumber but metadata.pageNumber differs: fails closed, checkpoint not advanced, lease released", async () => {
      rpcMock.mockResolvedValueOnce(leaseRow()).mockResolvedValueOnce({ data: true, error: null }); // release
      getPageMock.mockResolvedValueOnce(page({ pageNumber: 1 /* requested 0, server echoed 1 */ }));

      const result = await runZvooveInboundIngestion();

      expect(result).toEqual({ outcome: "failed", reason: "page_metadata_mismatch", pagesRead: 1 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeUndefined();
      const releaseCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_release_ingestion_lease");
      expect(releaseCall?.[1]).toEqual({ p_token: "token-a" });
    });

    test("response metadata.pageSize differs from the requested PageSize: fails closed, checkpoint not advanced", async () => {
      rpcMock.mockResolvedValueOnce(leaseRow()).mockResolvedValueOnce({ data: true, error: null }); // release
      getPageMock.mockResolvedValueOnce(page({ pageSize: 100 /* requested 20 */ }));

      const result = await runZvooveInboundIngestion();

      expect(result).toEqual({ outcome: "failed", reason: "page_metadata_mismatch", pagesRead: 1 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeUndefined();
    });

    // zvooveCandidateChangelogPageSchema (z.number().int()) already
    // guarantees totalPages is an integer — it does not, and cannot via
    // a bare type check, guarantee it is non-negative. This test proves
    // the additional runtime guard this ticket adds for exactly that
    // gap, not duplicating the schema's own integer check.
    test("negative totalPages: fails closed rather than being trusted to drive pagination", async () => {
      rpcMock.mockResolvedValueOnce(leaseRow()).mockResolvedValueOnce({ data: true, error: null }); // release
      getPageMock.mockResolvedValueOnce(page({ totalPages: -1 }));

      const result = await runZvooveInboundIngestion();

      expect(result).toEqual({ outcome: "failed", reason: "invalid_total_pages", pagesRead: 1 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeUndefined();
    });

    test("max-page safety bound reached: fails closed, checkpoint not advanced, no request beyond the bound", async () => {
      const MAX_CHANGELOG_PAGES = 15; // must match the production constant
      rpcMock.mockResolvedValueOnce(leaseRow()).mockResolvedValueOnce({ data: true, error: null }); // release
      // A server reporting an absurdly large totalPages must never be
      // trusted to drive that many requests — the independent bound is
      // what actually stops this, not the (untrustworthy) totalPages.
      for (let i = 0; i < MAX_CHANGELOG_PAGES; i++) {
        getPageMock.mockResolvedValueOnce(page({ pageNumber: i, totalPages: 999_999 }));
      }

      const result = await runZvooveInboundIngestion();

      expect(result).toEqual({ outcome: "failed", reason: "max_pages_exceeded", pagesRead: MAX_CHANGELOG_PAGES });
      expect(getPageMock).toHaveBeenCalledTimes(MAX_CHANGELOG_PAGES); // never the 16th request
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeUndefined();
    });

    test("page-fetch failure after an earlier page succeeded: fails, checkpoint not advanced, lease released", async () => {
      rpcMock
        .mockResolvedValueOnce(leaseRow())
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 0
        .mockResolvedValueOnce({ data: true, error: null }); // release
      getPageMock
        .mockResolvedValueOnce(page({ pageNumber: 0, totalPages: 2, entries: [{ candidateId: 1, status: "Inserted" }] }))
        .mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } }); // page 1 fails

      const result = await runZvooveInboundIngestion();

      expect(result).toEqual({ outcome: "failed", reason: "server_error", pagesRead: 1 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeUndefined();
      const releaseCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_release_ingestion_lease");
      expect(releaseCall?.[1]).toEqual({ p_token: "token-a" });
      // Page 0's discovery already committed and is not rolled back —
      // idempotent, safely re-discoverable on the retry that will
      // naturally happen once the (unadvanced) window is polled again.
      const discoverCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_discover_candidate");
      expect(discoverCall).toBeDefined();
    });

    // Approved architecture: totalPages is read fresh from EACH page's
    // own response, never frozen from page 0 and required to agree —
    // the OpenAPI contract does not document snapshot pagination, and a
    // live-changing changelog is not currently proven to be an error.
    // This must not automatically fail merely because the value changed;
    // bounded, correct behavior must still result.
    test("totalPages changes between pages: not treated as an automatic failure, bounded behavior remains correct", async () => {
      // Page 0 reports totalPages=3 (a third page appears to exist)...
      // by the time page 1 is fetched, the live total has shrunk to 2
      // (e.g. the underlying window's true record count settled lower
      // than page 0's snapshot suggested). Using EACH page's own
      // totalPages — never one frozen from page 0 — means the loop
      // correctly terminates after page 1 rather than either failing
      // outright or blindly fetching a page 2 that no longer exists.
      rpcMock
        .mockResolvedValueOnce(leaseRow())
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 0
        .mockResolvedValueOnce({ data: null, error: null }) // discover, page 1
        .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null }); // advance
      getPageMock
        .mockResolvedValueOnce(page({ pageNumber: 0, totalPages: 3, entries: [{ candidateId: 1, status: "Inserted" }] }))
        .mockResolvedValueOnce(page({ pageNumber: 1, totalPages: 2, entries: [{ candidateId: 2, status: "Inserted" }] }));

      const result = await runZvooveInboundIngestion();

      expect(getPageMock).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ outcome: "completed", pagesRead: 2, discovered: 2 });
      const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
      expect(advanceCall).toBeDefined();
    });
  });

  test("a discover error (e.g. superseded lease) aborts without advancing the checkpoint", async () => {
    rpcMock
      .mockResolvedValueOnce(leaseRow())
      .mockResolvedValueOnce({ data: null, error: { code: "P0003", message: "lease no longer valid" } }) // discover fails
      .mockResolvedValueOnce({ data: true, error: null }); // release
    getPageMock.mockResolvedValueOnce(page({ entries: [{ candidateId: 1, status: "Inserted" }] }));

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "P0003", pagesRead: 1 });
    const advanceCall = rpcMock.mock.calls.find((c) => c[0] === "zvoove_inbound_advance_checkpoint");
    expect(advanceCall).toBeUndefined();
  });

  test("a superseded lease at advance time (empty result, no error) is reported as failed, not thrown", async () => {
    rpcMock.mockResolvedValueOnce(leaseRow()).mockResolvedValueOnce({ data: [], error: null }); // advance returns empty
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    const result = await runZvooveInboundIngestion();

    expect(result).toEqual({ outcome: "failed", reason: "lease_superseded", pagesRead: 1 });
  });

  test("no call ever sends LastId (correctness never depends on it)", async () => {
    rpcMock
      .mockResolvedValueOnce(leaseRow())
      .mockResolvedValueOnce({ data: [{ last_confirmed_to: FIXED_NOW.toISOString() }], error: null });
    getPageMock.mockResolvedValueOnce(page({ entries: [] }));

    await runZvooveInboundIngestion();

    for (const call of getPageMock.mock.calls) {
      expect(call[0]).not.toHaveProperty("lastId");
      expect(call[0]).not.toHaveProperty("LastId");
    }
  });
});
