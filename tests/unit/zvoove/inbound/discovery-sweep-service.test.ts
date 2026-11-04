import { describe, expect, test, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
const fromMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, from: fromMock }),
}));

const getZvooveCandidateListMock = vi.fn();
vi.mock("@/lib/zvoove/candidate-list-service", () => ({
  getZvooveCandidateList: (...args: unknown[]) => getZvooveCandidateListMock(...args),
}));

const processZvooveInboundCandidateMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/processing-service", () => ({
  processZvooveInboundCandidate: (...args: unknown[]) => processZvooveInboundCandidateMock(...args),
}));

import {
  discoveryCreatedAfter,
  previousBerlinCalendarDay,
  runZvooveCandidateListDiscoverySweep,
} from "@/lib/zvoove/inbound/discovery-sweep-service";

type KnownRow = { id: string; zvoove_resource_id: string; status: string };

type Scenario = {
  officeIds?: number[];
  officeError?: { code: string };
  continuity?: "healthy" | "gap" | "bootstrap";
  previousSuccess?: string | null;
  beginError?: { code: string };
  beginData?: unknown;
  known?: KnownRow[];
  knownError?: { code: string };
  retry?: { id: string }[];
  retryError?: { code: string };
  recordOutcome?: (resourceId: string) => { id: string; outcome: "staged" | "discovered" | "existing" } | { error: { code: string } };
  completeError?: { code: string };
};

const SWEEP_ID = "11111111-1111-4111-8111-111111111111";

function candidate(id: number, officeId: number | null = 100) {
  return { candidateId: id, name: "Synthetic", status: "Applicant", officeId, entryDate: "2026-10-06" };
}

/** Wires the Supabase mocks for one sweep. Returns the RPC call log. */
function arrange(s: Scenario = {}) {
  const continuity = s.continuity ?? "healthy";
  const completeCalls: Record<string, unknown>[] = [];
  const recordCalls: Record<string, unknown>[] = [];
  const retryFilters: { column: string; values: unknown[] }[] = [];

  fromMock.mockImplementation((table: string) => {
    if (table === "zvoove_office_branches") {
      return {
        select: () =>
          Promise.resolve(
            s.officeError
              ? { data: null, error: s.officeError }
              : { data: (s.officeIds ?? [100]).map((zvoove_office_id) => ({ zvoove_office_id })), error: null },
          ),
      };
    }
    if (table === "zvoove_inbound_candidates") {
      return {
        select: () => ({
          in: (column: string, values: string[]) => {
            if (column === "zvoove_resource_id") {
              return Promise.resolve(
                s.knownError
                  ? { data: null, error: s.knownError }
                  : { data: (s.known ?? []).filter((r) => values.includes(r.zvoove_resource_id)), error: null },
              );
            }
            retryFilters.push({ column, values });
            return {
              or: (filter: string) => {
                retryFilters.push({ column: "or", values: [filter] });
                return {
                  order: () => ({
                    limit: () =>
                      Promise.resolve(
                        s.retryError ? { data: null, error: s.retryError } : { data: s.retry ?? [], error: null },
                      ),
                  }),
                };
              },
            };
          },
        }),
      };
    }
    throw new Error(`unexpected table ${table}`);
  });

  rpcMock.mockImplementation((name: string, args: Record<string, unknown>) => {
    if (name === "zvoove_discovery_begin_sweep") {
      if (s.beginError) return Promise.resolve({ data: null, error: s.beginError });
      return Promise.resolve({
        data: s.beginData ?? [
          {
            sweep_id: SWEEP_ID,
            sweep_started_at: "2026-10-07T12:00:00.000Z",
            sweep_continuity: continuity,
            previous_successful_sweep_started_at: s.previousSuccess ?? null,
          },
        ],
        error: null,
      });
    }
    if (name === "zvoove_discovery_record_candidate") {
      recordCalls.push(args);
      const result = s.recordOutcome
        ? s.recordOutcome(String(args.p_zvoove_resource_id))
        : { id: `inbound-${args.p_zvoove_resource_id}`, outcome: continuity === "healthy" ? ("discovered" as const) : ("staged" as const) };
      if ("error" in result) return Promise.resolve({ data: null, error: result.error });
      return Promise.resolve({
        data: [{ inbound_candidate_id: result.id, inbound_status: "x", record_outcome: result.outcome }],
        error: null,
      });
    }
    if (name === "zvoove_discovery_complete_sweep") {
      completeCalls.push(args);
      return Promise.resolve({ data: [{ recorded: true }], error: s.completeError ?? null });
    }
    throw new Error(`unexpected rpc ${name}`);
  });

  return { completeCalls, recordCalls, retryFilters };
}

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  getZvooveCandidateListMock.mockReset();
  processZvooveInboundCandidateMock.mockReset();
  processZvooveInboundCandidateMock.mockResolvedValue({ outcome: "imported", applicantId: "app" });
});

describe("previousBerlinCalendarDay", () => {
  test("an ordinary midday UTC timestamp: yesterday in Europe/Berlin", () => {
    // Midday UTC is midday-ish in Berlin too (CEST, UTC+2 in September)
    // — no boundary effect, just the plain "yesterday" case.
    expect(previousBerlinCalendarDay(new Date("2026-09-25T12:00:00.000Z"))).toBe("2026-09-24");
  });

  test("UTC/Berlin calendar-day mismatch: a UTC timestamp still on 'today' but already 'tomorrow' in Berlin (CEST, UTC+2)", () => {
    // 2026-09-24T23:30 UTC = 2026-09-25T01:30 CEST — Berlin has already
    // rolled over to the 25th. The UTC calendar day (24th) would give a
    // different, wrong answer (23rd) — this is exactly the bug this
    // function fixes.
    expect(previousBerlinCalendarDay(new Date("2026-09-24T23:30:00.000Z"))).toBe("2026-09-24");
  });

  test("the same UTC/Berlin mismatch in winter (CET, UTC+1) — the offset itself is resolved dynamically, not hardcoded", () => {
    // 2026-01-15T23:30 UTC = 2026-01-16T00:30 CET — Berlin has already
    // rolled over to the 16th, using the *winter* +1 offset, not +2.
    expect(previousBerlinCalendarDay(new Date("2026-01-15T23:30:00.000Z"))).toBe("2026-01-15");
  });

  test("crosses a month boundary correctly", () => {
    expect(previousBerlinCalendarDay(new Date("2026-10-01T12:00:00.000Z"))).toBe("2026-09-30");
  });

  test("crosses a year boundary correctly", () => {
    expect(previousBerlinCalendarDay(new Date("2027-01-01T12:00:00.000Z"))).toBe("2026-12-31");
  });
});

describe("discoveryCreatedAfter", () => {
  const now = new Date("2026-10-07T12:00:00.000Z");

  test("healthy and bootstrap sweeps use the ordinary previous-Berlin-day window", () => {
    expect(discoveryCreatedAfter("healthy", "2026-10-07T11:59:00.000Z", now)).toBe("2026-10-06");
    expect(discoveryCreatedAfter("bootstrap", null, now)).toBe("2026-10-06");
  });

  test("after a gap the window reaches back to the day before the last successful sweep", () => {
    expect(discoveryCreatedAfter("gap", "2026-10-02T18:51:00.000Z", now)).toBe("2026-10-01");
  });

  test("a short gap never narrows the ordinary window", () => {
    expect(discoveryCreatedAfter("gap", "2026-10-07T11:00:00.000Z", now)).toBe("2026-10-06");
  });

  test("the catch-up lookback is capped at 30 days", () => {
    expect(discoveryCreatedAfter("gap", "2026-01-01T00:00:00.000Z", now)).toBe("2026-09-07");
  });

  test("an unparseable previous timestamp falls back to the ordinary window", () => {
    expect(discoveryCreatedAfter("gap", "not-a-date", now)).toBe("2026-10-06");
  });
});

describe("runZvooveCandidateListDiscoverySweep", () => {
  test("no mapped office: no sweep is begun or completed and the watermark is untouched", async () => {
    arrange({ officeIds: [] });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(summary).toMatchObject({ outcome: "completed", continuityAdvanced: false, listedCount: 0 });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(getZvooveCandidateListMock).not.toHaveBeenCalled();
  });

  test("an office-lookup database error is a prerequisite failure and never begins a sweep", async () => {
    arrange({ officeError: { code: "57014" } });

    expect(await runZvooveCandidateListDiscoverySweep()).toEqual({
      outcome: "prerequisite_failed",
      stage: "office_lookup",
      reason: "57014",
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a begin_sweep RPC error is a prerequisite failure and no Zvoove call is made", async () => {
    arrange({ beginError: { code: "P0002" } });

    expect(await runZvooveCandidateListDiscoverySweep()).toEqual({
      outcome: "prerequisite_failed",
      stage: "sweep_begin",
      reason: "P0002",
    });
    expect(getZvooveCandidateListMock).not.toHaveBeenCalled();
  });

  test.each([
    ["not an array", { sweep_id: "x" }],
    ["empty", []],
    ["unknown continuity value", [{ sweep_id: SWEEP_ID, sweep_continuity: "maybe", previous_successful_sweep_started_at: null }]],
    ["missing sweep id", [{ sweep_continuity: "healthy", previous_successful_sweep_started_at: null }]],
  ])("a malformed begin_sweep response (%s) fails closed before any Zvoove call", async (_label, beginData) => {
    arrange({ beginData });

    expect(await runZvooveCandidateListDiscoverySweep()).toMatchObject({
      outcome: "prerequisite_failed",
      stage: "sweep_begin",
      reason: "UNEXPECTED_RESPONSE_SHAPE",
    });
    expect(getZvooveCandidateListMock).not.toHaveBeenCalled();
  });

  test("a failed list call completes the sweep as FAILED with a safe code, so the watermark cannot advance", async () => {
    const { completeCalls } = arrange();
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: false, error: { code: "server_error" } });

    expect(await runZvooveCandidateListDiscoverySweep()).toEqual({ outcome: "list_failed", reason: "server_error" });
    expect(completeCalls).toEqual([
      {
        p_sweep_id: SWEEP_ID,
        p_succeeded: false,
        p_failure_code: "server_error",
        p_listed_count: null,
        p_discovered_count: null,
        p_staged_count: null,
      },
    ]);
    expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
  });

  test("an unsafe failure code is never persisted verbatim", async () => {
    const { completeCalls } = arrange();
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: false, error: { code: "Some Provider Message!" } });

    await runZvooveCandidateListDiscoverySweep();

    expect(completeCalls[0].p_failure_code).toBe("unknown");
  });

  test("list call uses the mapped offices, Applicant only, and the ordinary window when healthy", async () => {
    arrange({ officeIds: [100, 200] });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [] });

    await runZvooveCandidateListDiscoverySweep();

    const call = getZvooveCandidateListMock.mock.calls[0][0];
    expect(call.officeIds).toEqual([100, 200]);
    expect(call.statuses).toEqual(["Applicant"]);
    expect(call.createdAfter).toBe(previousBerlinCalendarDay());
  });

  test("after a gap the list window reaches back to cover the gap", async () => {
    // The catch-up lookback is capped at 30 days, so the clock is pinned: against the real
    // date this fixed previousSuccess falls outside the cap and the assertion would expire.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-07T12:00:00.000Z"));
    try {
      arrange({ continuity: "gap", previousSuccess: "2026-10-02T18:51:00.000Z" });
      getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [] });

      await runZvooveCandidateListDiscoverySweep();

      expect(getZvooveCandidateListMock.mock.calls[0][0].createdAfter <= "2026-10-01").toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("HEALTHY: an unknown candidate is recorded as discovered and processed exactly once with candidate_id", async () => {
    const { recordCalls, completeCalls } = arrange({ continuity: "healthy" });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158)] });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(recordCalls).toEqual([
      { p_sweep_id: SWEEP_ID, p_zvoove_resource_id: "100007158", p_zvoove_office_id: 100, p_entry_date: "2026-10-06" },
    ]);
    expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(1);
    expect(processZvooveInboundCandidateMock).toHaveBeenCalledWith("inbound-100007158", "candidate_id");
    expect(summary).toEqual({
      outcome: "completed",
      continuity: "healthy",
      continuityAdvanced: true,
      listedCount: 1,
      eligibleCount: 1,
      stagedCount: 0,
      processedCount: 1,
      outcomes: { imported: 1 },
    });
    expect(completeCalls[0]).toMatchObject({ p_succeeded: true, p_failure_code: null, p_discovered_count: 1, p_staged_count: 0 });
  });

  test.each(["gap", "bootstrap"] as const)(
    "%s: an unknown candidate is STAGED and never claimed, imported or invited — yet the sweep still counts as successful",
    async (continuity) => {
      const { completeCalls } = arrange({ continuity, previousSuccess: "2026-10-02T18:51:00.000Z" });
      getZvooveCandidateListMock.mockResolvedValueOnce({
        success: true,
        candidates: [candidate(100007177), candidate(100007178)],
      });

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
      expect(summary).toMatchObject({
        outcome: "completed",
        continuity,
        continuityAdvanced: true,
        stagedCount: 2,
        eligibleCount: 0,
        processedCount: 0,
      });
      expect(completeCalls[0]).toMatchObject({ p_succeeded: true, p_staged_count: 2, p_discovered_count: 0 });
    },
  );

  test("a candidate already recorded by a concurrent sweep ('existing') is neither staged nor processed here", async () => {
    arrange({ recordOutcome: (id) => ({ id: `inbound-${id}`, outcome: "existing" }) });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158)] });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ stagedCount: 0, processedCount: 0, continuityAdvanced: true });
  });

  test.each([
    "imported",
    "office_unmapped",
    "personalnummer_unresolved",
    "candidate_data_incomplete",
    "candidate_not_found",
    "awaiting_release",
    "dismissed",
  ])("a known candidate in the settled/blocked/staged status '%s' is skipped with no record, no claim, no processing", async (status) => {
    const { recordCalls } = arrange({ known: [{ id: "k1", zvoove_resource_id: "100007158", status }] });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158)] });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(recordCalls).toEqual([]);
    expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ eligibleCount: 0, processedCount: 0, stagedCount: 0 });
  });

  test.each(["discovered", "processing_failed", "import_failed", "email_missing", "identity_conflict"])(
    "a known candidate in the retryable status '%s' is retried without being re-recorded",
    async (status) => {
      const { recordCalls } = arrange({ known: [{ id: "k1", zvoove_resource_id: "100007158", status }] });
      getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158)] });

      await runZvooveCandidateListDiscoverySweep();

      expect(recordCalls).toEqual([]);
      expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(1);
      expect(processZvooveInboundCandidateMock).toHaveBeenCalledWith("k1", "candidate_id");
    },
  );

  test("the DB-wide retry picks up pre-import rows the list no longer reaches, and never processes a row twice", async () => {
    arrange({
      known: [{ id: "k1", zvoove_resource_id: "100007158", status: "processing_failed" }],
      retry: [{ id: "k1" }, { id: "k2" }],
    });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158)] });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(processZvooveInboundCandidateMock.mock.calls.map((c) => c[0])).toEqual(["k1", "k2"]);
    expect(summary).toMatchObject({ processedCount: 2, eligibleCount: 2 });
  });

  test("the DB-wide retry only considers pre-import statuses of rows recorded by list discovery, injected by an operator, or released by Office", async () => {
    const { retryFilters } = arrange();
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [] });

    await runZvooveCandidateListDiscoverySweep();

    expect(retryFilters).toEqual([
      { column: "status", values: ["discovered", "processing_failed", "import_failed"] },
      { column: "or", values: ["discovery_source.in.(candidate_list,administrative),released_at.not.is.null"] },
    ]);
  });

  test("a failing DB-wide retry lookup never fails discovery", async () => {
    arrange({ retryError: { code: "57014" } });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [] });

    expect(await runZvooveCandidateListDiscoverySweep()).toMatchObject({ outcome: "completed", continuityAdvanced: true });
  });

  test("a known-candidates lookup failure completes the sweep as FAILED and processes nothing", async () => {
    const { completeCalls } = arrange({ knownError: { code: "57014" } });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158)] });

    expect(await runZvooveCandidateListDiscoverySweep()).toEqual({
      outcome: "prerequisite_failed",
      stage: "known_candidates_lookup",
      reason: "57014",
    });
    expect(completeCalls[0]).toMatchObject({ p_succeeded: false, p_failure_code: "known_lookup_failed" });
    expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
  });

  test("a record failure for any candidate means the sweep is NOT successful — the watermark must not advance past it", async () => {
    const { completeCalls } = arrange({
      continuity: "healthy",
      recordOutcome: (id) =>
        id === "100007159" ? { error: { code: "40001" } } : { id: `inbound-${id}`, outcome: "discovered" },
    });
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [candidate(100007158), candidate(100007159)],
    });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(summary).toMatchObject({ outcome: "completed", continuityAdvanced: false });
    expect(completeCalls[0]).toMatchObject({ p_succeeded: false, p_failure_code: "candidate_record_failed" });
    // The candidate that WAS recorded is still processed normally.
    expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(1);
  });

  test("more unknown candidates than the record cap: the surplus is not recorded and the sweep is NOT successful", async () => {
    const { recordCalls, completeCalls } = arrange({ continuity: "gap", previousSuccess: "2026-10-02T00:00:00.000Z" });
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: Array.from({ length: 501 }, (_, i) => candidate(100000000 + i)),
    });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(recordCalls).toHaveLength(500);
    expect(summary).toMatchObject({ continuityAdvanced: false, stagedCount: 500 });
    expect(completeCalls[0]).toMatchObject({ p_succeeded: false, p_failure_code: "too_many_candidates" });
  });

  test("processing is bounded to 50 candidates per sweep even when more are eligible", async () => {
    arrange({ continuity: "healthy" });
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: Array.from({ length: 60 }, (_, i) => candidate(100000000 + i)),
    });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(50);
    expect(summary).toMatchObject({ eligibleCount: 60, processedCount: 50, continuityAdvanced: true });
  });

  test("a per-candidate processing exception is tallied, never fails discovery, and does not block the watermark", async () => {
    arrange({ continuity: "healthy" });
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [candidate(100007158), candidate(100007159)],
    });
    processZvooveInboundCandidateMock.mockRejectedValueOnce(new TypeError("boom"));
    processZvooveInboundCandidateMock.mockResolvedValueOnce({ outcome: "imported", applicantId: "a" });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(summary).toMatchObject({ continuityAdvanced: true, outcomes: { unexpected_error: 1, imported: 1 } });
  });

  test("when complete_sweep itself fails the sweep is reported as a prerequisite failure (watermark not advanced)", async () => {
    arrange({ completeError: { code: "57014" } });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [] });

    expect(await runZvooveCandidateListDiscoverySweep()).toEqual({
      outcome: "prerequisite_failed",
      stage: "sweep_complete",
      reason: "UNKNOWN",
    });
  });

  test("an unexpected exception completes the sweep as failed and is rethrown for the orchestrator", async () => {
    const { completeCalls } = arrange();
    getZvooveCandidateListMock.mockRejectedValueOnce(new RangeError("boom"));

    await expect(runZvooveCandidateListDiscoverySweep()).rejects.toThrow("boom");
    expect(completeCalls[0]).toMatchObject({ p_succeeded: false, p_failure_code: "unexpected_error" });
  });

  test("with a single mapped office a list item without an office id is recorded under that office", async () => {
    const { recordCalls } = arrange({ officeIds: [100] });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158, null)] });

    await runZvooveCandidateListDiscoverySweep();

    expect(recordCalls[0].p_zvoove_office_id).toBe(100);
  });

  test("with several mapped offices and no office id on the item the office stays null (never guessed)", async () => {
    const { recordCalls } = arrange({ officeIds: [100, 200] });
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [candidate(100007158, null)] });

    await runZvooveCandidateListDiscoverySweep();

    expect(recordCalls[0].p_zvoove_office_id).toBeNull();
  });

  test("an unparseable entry date is dropped rather than failing the record call", async () => {
    const { recordCalls } = arrange();
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [{ ...candidate(100007158), entryDate: "garbage" }],
    });

    await runZvooveCandidateListDiscoverySweep();

    expect(recordCalls[0].p_entry_date).toBeNull();
  });
});

describe("backlog larger than the per-sweep record cap drains deterministically (the list endpoint has no pagination)", () => {
  /** A tiny stateful stand-in for the database: durable known ids + a watermark. */
  function statefulWorld(totalCandidates: number) {
    const known = new Set<string>();
    const watermark = { advancedCount: 0 };
    const ids = Array.from({ length: totalCandidates }, (_, i) => 100_000_000 + i);

    fromMock.mockImplementation((table: string) => {
      if (table === "zvoove_office_branches") {
        return { select: () => Promise.resolve({ data: [{ zvoove_office_id: 100 }], error: null }) };
      }
      return {
        select: () => ({
          in: (column: string, values: string[]) =>
            column === "zvoove_resource_id"
              ? Promise.resolve({
                  data: values.filter((v) => known.has(v)).map((v) => ({ id: `i-${v}`, zvoove_resource_id: v, status: "awaiting_release" })),
                  error: null,
                })
              : { or: () => ({ order: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) },
        }),
      };
    });
    rpcMock.mockImplementation((name: string, args: Record<string, unknown>) => {
      if (name === "zvoove_discovery_begin_sweep") {
        return Promise.resolve({
          data: [
            {
              sweep_id: "s",
              sweep_started_at: "2026-10-07T12:00:00.000Z",
              sweep_continuity: "gap",
              previous_successful_sweep_started_at: "2026-10-02T00:00:00.000Z",
            },
          ],
          error: null,
        });
      }
      if (name === "zvoove_discovery_record_candidate") {
        const id = String(args.p_zvoove_resource_id);
        const existed = known.has(id);
        known.add(id);
        return Promise.resolve({
          data: [{ inbound_candidate_id: `i-${id}`, inbound_status: "awaiting_release", record_outcome: existed ? "existing" : "staged" }],
          error: null,
        });
      }
      if (name === "zvoove_discovery_complete_sweep") {
        if (args.p_succeeded) watermark.advancedCount += 1;
        return Promise.resolve({ data: [{ recorded: true }], error: null });
      }
      throw new Error(`unexpected rpc ${name}`);
    });
    // The real endpoint returns the FULL array every time, in the same order.
    getZvooveCandidateListMock.mockImplementation(() =>
      Promise.resolve({ success: true, candidates: ids.map((candidateId) => candidate(candidateId)) }),
    );
    return { known, watermark };
  }

  test("700 unknown candidates after an outage: sweep 1 records 500 and is NOT successful, sweep 2 records the remaining 200 and IS successful, sweep 3 finds nothing new", async () => {
    const { known, watermark } = statefulWorld(700);

    const sweep1 = await runZvooveCandidateListDiscoverySweep();
    expect(sweep1).toMatchObject({ outcome: "completed", continuityAdvanced: false, stagedCount: 500 });
    expect(known.size).toBe(500);
    expect(watermark.advancedCount).toBe(0); // nothing claimed complete while 200 were unrecorded

    const sweep2 = await runZvooveCandidateListDiscoverySweep();
    expect(sweep2).toMatchObject({ outcome: "completed", continuityAdvanced: true, stagedCount: 200 });
    expect(known.size).toBe(700);
    expect(watermark.advancedCount).toBe(1);

    const sweep3 = await runZvooveCandidateListDiscoverySweep();
    expect(sweep3).toMatchObject({ outcome: "completed", continuityAdvanced: true, stagedCount: 0 });
    expect(known.size).toBe(700);
  });

  test("a backlog of several caps still drains, one cap per sweep, and only the last sweep is successful", async () => {
    const { known, watermark } = statefulWorld(1_300);

    const results = [];
    for (let i = 0; i < 3; i += 1) results.push(await runZvooveCandidateListDiscoverySweep());

    expect(results.map((r) => (r.outcome === "completed" ? r.continuityAdvanced : null))).toEqual([false, false, true]);
    expect(known.size).toBe(1_300);
    expect(watermark.advancedCount).toBe(1);
  });
});
