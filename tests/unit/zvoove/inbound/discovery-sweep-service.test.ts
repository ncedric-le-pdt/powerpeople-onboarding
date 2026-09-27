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

import { runZvooveCandidateListDiscoverySweep, previousBerlinCalendarDay } from "@/lib/zvoove/inbound/discovery-sweep-service";

function officeBranchesLookup(officeIds: number[]) {
  return { select: () => Promise.resolve({ data: officeIds.map((zvoove_office_id) => ({ zvoove_office_id })), error: null }) };
}

function knownCandidatesLookup(rows: { zvoove_resource_id: string; status: string }[]) {
  return { select: () => ({ in: () => Promise.resolve({ data: rows, error: null }) }) };
}

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  getZvooveCandidateListMock.mockReset();
  processZvooveInboundCandidateMock.mockReset();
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

describe("runZvooveCandidateListDiscoverySweep", () => {
  test("no candidates returned by the list call: zero further DB/processing work", async () => {
    fromMock.mockReturnValueOnce(officeBranchesLookup([100]));
    getZvooveCandidateListMock.mockResolvedValueOnce({ success: true, candidates: [] });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(summary).toEqual({ outcome: "completed", listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} });
    expect(fromMock).toHaveBeenCalledTimes(1); // office lookup only — no known-candidates SELECT
    expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
  });

  test("all returned candidates already known and imported: no detail GET, no re-import, no RPC calls at all", async () => {
    fromMock
      .mockReturnValueOnce(officeBranchesLookup([100]))
      .mockReturnValueOnce(knownCandidatesLookup([{ zvoove_resource_id: "100007136", status: "imported" }]));
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [{ candidateId: 100007136, name: "Jasin", status: "Applicant", officeId: 100, entryDate: null }],
    });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(summary).toEqual({ outcome: "completed", listedCount: 1, eligibleCount: 0, processedCount: 0, outcomes: {} });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
  });

  test.each(["office_unmapped", "personalnummer_unresolved", "candidate_data_incomplete", "candidate_not_found"])(
    "a known candidate in the administratively-blocked status '%s' is skipped, never reprocessed automatically",
    async (status) => {
      fromMock
        .mockReturnValueOnce(officeBranchesLookup([100]))
        .mockReturnValueOnce(knownCandidatesLookup([{ zvoove_resource_id: "100007158", status }]));
      getZvooveCandidateListMock.mockResolvedValueOnce({
        success: true,
        candidates: [{ candidateId: 100007158, name: "Maximilian", status: "Applicant", officeId: 100, entryDate: null }],
      });

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(summary).toEqual({ outcome: "completed", listedCount: 1, eligibleCount: 0, processedCount: 0, outcomes: {} });
      expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
    },
  );

  test("an unknown candidate is discovered, claimed, and processed exactly once with personalnummerSource='candidate_id'", async () => {
    fromMock
      .mockReturnValueOnce(officeBranchesLookup([100]))
      .mockReturnValueOnce(knownCandidatesLookup([]));
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [{ candidateId: 100007158, name: "Maximilian", status: "Applicant", officeId: 100, entryDate: null }],
    });
    rpcMock.mockResolvedValueOnce({ data: [{ id: "inbound-row-1" }], error: null }); // discover
    processZvooveInboundCandidateMock.mockResolvedValueOnce({ outcome: "imported", applicantId: "applicant-1" });

    const summary = await runZvooveCandidateListDiscoverySweep();

    expect(summary).toEqual({ outcome: "completed", listedCount: 1, eligibleCount: 1, processedCount: 1, outcomes: { imported: 1 } });
    expect(rpcMock).toHaveBeenCalledWith("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: "100007158" });
    expect(processZvooveInboundCandidateMock).toHaveBeenCalledWith("inbound-row-1", "candidate_id");
    expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(1);
  });

  test.each(["discovered", "processing_failed", "email_missing"])(
    "a known candidate in the retryable status '%s' is processed again",
    async (status) => {
      fromMock
        .mockReturnValueOnce(officeBranchesLookup([100]))
        .mockReturnValueOnce(knownCandidatesLookup([{ zvoove_resource_id: "100007158", status }]));
      getZvooveCandidateListMock.mockResolvedValueOnce({
        success: true,
        candidates: [{ candidateId: 100007158, name: "Maximilian", status: "Applicant", officeId: 100, entryDate: null }],
      });
      rpcMock.mockResolvedValueOnce({ data: [{ id: "inbound-row-1" }], error: null });
      processZvooveInboundCandidateMock.mockResolvedValueOnce({ outcome: "imported", applicantId: "applicant-1" });

      const summary = await runZvooveCandidateListDiscoverySweep();

      if (summary.outcome !== "completed") throw new Error("expected a completed summary");
      expect(summary.processedCount).toBe(1);
      expect(processZvooveInboundCandidateMock).toHaveBeenCalledWith("inbound-row-1", "candidate_id");
    },
  );

  test("the SAME candidate returned repeatedly across separate sweeps, once already imported, is never reprocessed again", async () => {
    // Sweep 1: unknown, gets processed and imported.
    fromMock
      .mockReturnValueOnce(officeBranchesLookup([100]))
      .mockReturnValueOnce(knownCandidatesLookup([]));
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [{ candidateId: 100007158, name: "Maximilian", status: "Applicant", officeId: 100, entryDate: null }],
    });
    rpcMock.mockResolvedValueOnce({ data: [{ id: "inbound-row-1" }], error: null });
    processZvooveInboundCandidateMock.mockResolvedValueOnce({ outcome: "imported", applicantId: "applicant-1" });
    await runZvooveCandidateListDiscoverySweep();

    // Sweep 2: same candidate reappears in the list, now known+imported.
    fromMock
      .mockReturnValueOnce(officeBranchesLookup([100]))
      .mockReturnValueOnce(knownCandidatesLookup([{ zvoove_resource_id: "100007158", status: "imported" }]));
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [{ candidateId: 100007158, name: "Maximilian", status: "Applicant", officeId: 100, entryDate: null }],
    });
    const summary2 = await runZvooveCandidateListDiscoverySweep();

    expect(summary2).toEqual({ outcome: "completed", listedCount: 1, eligibleCount: 0, processedCount: 0, outcomes: {} });
    expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(1); // still just the one call from sweep 1
  });

  test("multiple unknown candidates in one sweep are each processed exactly once", async () => {
    fromMock
      .mockReturnValueOnce(officeBranchesLookup([100]))
      .mockReturnValueOnce(knownCandidatesLookup([]));
    getZvooveCandidateListMock.mockResolvedValueOnce({
      success: true,
      candidates: [
        { candidateId: 100007158, name: "A", status: "Applicant", officeId: 100, entryDate: null },
        { candidateId: 100007159, name: "B", status: "Applicant", officeId: 100, entryDate: null },
      ],
    });
    rpcMock
      .mockResolvedValueOnce({ data: [{ id: "inbound-row-1" }], error: null })
      .mockResolvedValueOnce({ data: [{ id: "inbound-row-2" }], error: null });
    processZvooveInboundCandidateMock
      .mockResolvedValueOnce({ outcome: "imported", applicantId: "applicant-1" })
      .mockResolvedValueOnce({ outcome: "email_missing", officeId: 100 });

    const summary = await runZvooveCandidateListDiscoverySweep();

    if (summary.outcome !== "completed") throw new Error("expected a completed summary");
    expect(summary.processedCount).toBe(2);
    expect(summary.outcomes).toEqual({ imported: 1, email_missing: 1 });
  });

  describe("error handling", () => {
    test.each([
      ["configuration_error", "ZVOOVE_API_KEY missing"],
      ["unauthorized", "candidate-list 401"],
      ["forbidden", "candidate-list 403"],
      ["rate_limited", "candidate-list 429"],
      ["server_error", "candidate-list 5xx"],
      ["timeout", "candidate-list network timeout"],
      ["network_error", "candidate-list fetch/network exception"],
      ["invalid_response", "candidate-list malformed/unparseable body"],
      ["unexpected_status", "candidate-list undocumented status code"],
    ])(
      "a candidate-list call failure (%s: %s) is surfaced as outcome='list_failed' with its reason, makes no state change, and never masquerades as a healthy empty cycle",
      async (code) => {
        fromMock.mockReturnValueOnce(officeBranchesLookup([100]));
        getZvooveCandidateListMock.mockResolvedValueOnce({ success: false, error: { code } });

        const summary = await runZvooveCandidateListDiscoverySweep();

        expect(summary).toEqual({ outcome: "list_failed", reason: code });
        expect(rpcMock).not.toHaveBeenCalled();
        expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
      },
    );

    test("an office-mapping lookup failure is surfaced as a prerequisite_failed outcome, never a healthy empty cycle, and aborts before any Zvoove call", async () => {
      fromMock.mockReturnValueOnce({ select: () => Promise.resolve({ data: null, error: { code: "UNKNOWN" } }) });

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(summary).toEqual({ outcome: "prerequisite_failed", stage: "office_lookup", reason: "UNKNOWN" });
      expect(getZvooveCandidateListMock).not.toHaveBeenCalled();
    });

    test("a legitimately empty office-mapping table (no error, zero rows) is still a healthy completed cycle, distinct from a lookup failure", async () => {
      fromMock.mockReturnValueOnce(officeBranchesLookup([]));

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(summary).toEqual({ outcome: "completed", listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} });
      expect(getZvooveCandidateListMock).not.toHaveBeenCalled();
    });

    test("a known-candidates lookup failure is surfaced as a prerequisite_failed outcome, never a healthy empty cycle, and aborts without processing anything", async () => {
      fromMock
        .mockReturnValueOnce(officeBranchesLookup([100]))
        .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: null, error: { code: "UNKNOWN" } }) }) });
      getZvooveCandidateListMock.mockResolvedValueOnce({
        success: true,
        candidates: [{ candidateId: 100007158, name: "A", status: "Applicant", officeId: 100, entryDate: null }],
      });

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(summary).toEqual({ outcome: "prerequisite_failed", stage: "known_candidates_lookup", reason: "UNKNOWN" });
      expect(processZvooveInboundCandidateMock).not.toHaveBeenCalled();
    });

    test("a candidate that throws during processing is tallied as unexpected_error and does not stop the sweep, without becoming a list_failed outcome (the list call itself succeeded)", async () => {
      fromMock
        .mockReturnValueOnce(officeBranchesLookup([100]))
        .mockReturnValueOnce(knownCandidatesLookup([]));
      getZvooveCandidateListMock.mockResolvedValueOnce({
        success: true,
        candidates: [{ candidateId: 100007158, name: "A", status: "Applicant", officeId: 100, entryDate: null }],
      });
      rpcMock.mockResolvedValueOnce({ data: [{ id: "inbound-row-1" }], error: null });
      processZvooveInboundCandidateMock.mockRejectedValueOnce(new Error("boom"));

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(summary.outcome).toBe("completed");
      if (summary.outcome !== "completed") throw new Error("expected a completed summary");
      expect(summary.outcomes).toEqual({ unexpected_error: 1 });
    });

    test("a discover-RPC failure for one candidate is skipped, never thrown, never blocks other candidates in the same sweep, and never becomes a list_failed outcome", async () => {
      fromMock
        .mockReturnValueOnce(officeBranchesLookup([100]))
        .mockReturnValueOnce(knownCandidatesLookup([]));
      getZvooveCandidateListMock.mockResolvedValueOnce({
        success: true,
        candidates: [
          { candidateId: 100007158, name: "A", status: "Applicant", officeId: 100, entryDate: null },
          { candidateId: 100007159, name: "B", status: "Applicant", officeId: 100, entryDate: null },
        ],
      });
      rpcMock
        .mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } }) // discover fails for the first
        .mockResolvedValueOnce({ data: [{ id: "inbound-row-2" }], error: null }); // succeeds for the second
      processZvooveInboundCandidateMock.mockResolvedValueOnce({ outcome: "imported", applicantId: "applicant-2" });

      const summary = await runZvooveCandidateListDiscoverySweep();

      expect(summary.outcome).toBe("completed");
      if (summary.outcome !== "completed") throw new Error("expected a completed summary");
      expect(summary.processedCount).toBe(1);
      expect(processZvooveInboundCandidateMock).toHaveBeenCalledTimes(1);
    });
  });
});
