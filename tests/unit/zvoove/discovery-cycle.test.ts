import { describe, expect, test, vi } from "vitest";
import { runZvooveDiscoveryCycle, classifyDiscoveryCycle, type ZvooveDiscoveryCycleSummary } from "@/lib/zvoove/discovery-cycle";

vi.mock("server-only", () => ({}));

const discoveryMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/discovery-sweep-service", () => ({
  runZvooveCandidateListDiscoverySweep: (...args: unknown[]) => discoveryMock(...args),
}));

const invitationsMock = vi.fn();
vi.mock("@/lib/zvoove/invitation/processing-service", () => ({
  runZvooveInvitationProcessingPass: (...args: unknown[]) => invitationsMock(...args),
}));

const NOMINAL_DISCOVERY = {
  outcome: "completed" as const,
  continuity: "healthy" as const,
  continuityAdvanced: true,
  listedCount: 1,
  eligibleCount: 1,
  stagedCount: 0,
  processedCount: 1,
  outcomes: { imported: 1 },
};
const NOMINAL_INVITATIONS = { configured: true, reconciledCount: 1, attempted: 1, outcomes: { sent: 1 } };

describe("runZvooveDiscoveryCycle", () => {
  test("calls discovery, then invitations, in that exact order", async () => {
    const order: string[] = [];
    discoveryMock.mockImplementationOnce(async () => {
      order.push("discovery");
      return NOMINAL_DISCOVERY;
    });
    invitationsMock.mockImplementationOnce(async () => {
      order.push("invitations");
      return NOMINAL_INVITATIONS;
    });

    await runZvooveDiscoveryCycle();

    expect(order).toEqual(["discovery", "invitations"]);
  });

  test("a nominal cycle reports both stages as completed with their real results", async () => {
    discoveryMock.mockResolvedValueOnce(NOMINAL_DISCOVERY);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveDiscoveryCycle();

    expect(summary).toEqual({
      discovery: { status: "completed", result: NOMINAL_DISCOVERY },
      invitations: { status: "completed", result: NOMINAL_INVITATIONS },
    });
  });

  test("a discovery failure (documented outcome, not a throw) does not prevent invitation processing from running", async () => {
    discoveryMock.mockResolvedValueOnce({ outcome: "list_failed", reason: "server_error" });
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveDiscoveryCycle();

    expect(invitationsMock).toHaveBeenCalledTimes(1);
    expect(summary.invitations).toEqual({ status: "completed", result: NOMINAL_INVITATIONS });
  });

  test("a discovery throw does not prevent invitation processing from running, and is reduced to a safe errorName", async () => {
    discoveryMock.mockImplementationOnce(() => {
      throw new TypeError("boom — should never appear in the summary");
    });
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveDiscoveryCycle();

    expect(summary.discovery).toEqual({ status: "threw", errorName: "TypeError" });
    expect(JSON.stringify(summary)).not.toContain("should never appear");
    expect(invitationsMock).toHaveBeenCalledTimes(1);
    expect(summary.invitations).toEqual({ status: "completed", result: NOMINAL_INVITATIONS });
  });

  test("an invitations throw is represented safely and never undoes/alters discovery's own result", async () => {
    discoveryMock.mockResolvedValueOnce(NOMINAL_DISCOVERY);
    invitationsMock.mockImplementationOnce(() => {
      throw new Error("invitations exploded");
    });

    const summary = await runZvooveDiscoveryCycle();

    expect(summary.discovery).toEqual({ status: "completed", result: NOMINAL_DISCOVERY });
    expect(summary.invitations).toEqual({ status: "threw", errorName: "Error" });
  });

  test("a non-Error throw (e.g. a string) is reduced to UNKNOWN, never the thrown value itself", async () => {
    discoveryMock.mockImplementationOnce(() => {
      throw "a raw string throw";
    });
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveDiscoveryCycle();

    expect(summary.discovery).toEqual({ status: "threw", errorName: "UNKNOWN" });
  });

  test("the aggregate summary never contains PII regardless of stage outcomes", async () => {
    discoveryMock.mockResolvedValueOnce(NOMINAL_DISCOVERY);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveDiscoveryCycle();
    const serialized = JSON.stringify(summary);

    expect(serialized).not.toMatch(/@/); // no email-shaped value
    expect(serialized).not.toMatch(/applicant|personalnummer|firstName|lastName|email/i);
  });
});

describe("classifyDiscoveryCycle", () => {
  function summaryWith(overrides: Partial<ZvooveDiscoveryCycleSummary>): ZvooveDiscoveryCycleSummary {
    return {
      discovery: { status: "completed", result: NOMINAL_DISCOVERY },
      invitations: { status: "completed", result: NOMINAL_INVITATIONS },
      ...overrides,
    };
  }

  test("a fully nominal cycle classifies as ok", () => {
    expect(classifyDiscoveryCycle(summaryWith({}))).toBe("ok");
  });

  test("a genuinely zero-count discovery result (list call succeeded, zero candidates today) classifies as ok", () => {
    const summary = summaryWith({
      discovery: {
        status: "completed",
        result: { ...NOMINAL_DISCOVERY, listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} },
      },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("ok");
  });

  test("a per-candidate processing failure inside a completed discovery result (list call itself succeeded) classifies as ok, not discovery_unavailable", () => {
    const summary = summaryWith({
      discovery: {
        status: "completed",
        result: { ...NOMINAL_DISCOVERY, outcomes: { unexpected_error: 1 } },
      },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("ok");
  });

  test("invitations.configured=false classifies as configuration_missing", () => {
    const summary = summaryWith({
      invitations: { status: "completed", result: { configured: false, reconciledCount: 0, attempted: 0, outcomes: {} } },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("configuration_missing");
  });

  test("discovery outcome=list_failed with reason=configuration_error classifies as configuration_missing", () => {
    const summary = summaryWith({
      discovery: { status: "completed", result: { outcome: "list_failed", reason: "configuration_error" } },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("configuration_missing");
  });

  test.each(["unauthorized", "forbidden", "rate_limited", "server_error", "timeout", "network_error", "invalid_response", "unexpected_status"] as const)(
    "discovery outcome=list_failed with reason=%s classifies as discovery_unavailable, never a healthy 'ok'",
    (reason) => {
      const summary = summaryWith({
        discovery: { status: "completed", result: { outcome: "list_failed", reason } },
      });
      expect(classifyDiscoveryCycle(summary)).toBe("discovery_unavailable");
    },
  );

  test("discovery outcome=prerequisite_failed (office-mapping lookup) classifies as discovery_unavailable, never a healthy 'ok'", () => {
    const summary = summaryWith({
      discovery: { status: "completed", result: { outcome: "prerequisite_failed", stage: "office_lookup", reason: "UNKNOWN" } },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("discovery_unavailable");
  });

  test("discovery outcome=prerequisite_failed (known-candidates lookup) classifies as discovery_unavailable, never a healthy 'ok'", () => {
    const summary = summaryWith({
      discovery: {
        status: "completed",
        result: { outcome: "prerequisite_failed", stage: "known_candidates_lookup", reason: "UNKNOWN" },
      },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("discovery_unavailable");
  });

  test("a prerequisite_failed discovery result is never classified configuration_missing (it is never a Zvoove config signal)", () => {
    const summary = summaryWith({
      discovery: { status: "completed", result: { outcome: "prerequisite_failed", stage: "office_lookup", reason: "UNKNOWN" } },
    });
    expect(classifyDiscoveryCycle(summary)).not.toBe("configuration_missing");
  });

  test("any stage having thrown classifies as unexpected_error", () => {
    const summary = summaryWith({ discovery: { status: "threw", errorName: "Error" } });
    expect(classifyDiscoveryCycle(summary)).toBe("unexpected_error");
  });

  test("unexpected_error takes precedence over a simultaneous configuration_missing condition", () => {
    const summary = summaryWith({
      discovery: { status: "threw", errorName: "TypeError" },
      invitations: { status: "completed", result: { configured: false, reconciledCount: 0, attempted: 0, outcomes: {} } },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("unexpected_error");
  });

  test("unexpected_error takes precedence over a simultaneous discovery_unavailable condition", () => {
    const summary = summaryWith({
      discovery: { status: "completed", result: { outcome: "list_failed", reason: "server_error" } },
      invitations: { status: "threw", errorName: "Error" },
    });
    expect(classifyDiscoveryCycle(summary)).toBe("unexpected_error");
  });
});

describe("classifyDiscoveryCycle — continuity-gated discovery", () => {
  function summaryWith(discovery: ZvooveDiscoveryCycleSummary["discovery"]): ZvooveDiscoveryCycleSummary {
    return { discovery, invitations: { status: "completed", result: NOMINAL_INVITATIONS } };
  }

  test("a sweep that staged candidates (gap / bootstrap) is a healthy 'ok' cycle — staging is the safe outcome, not a failure", () => {
    for (const continuity of ["gap", "bootstrap"] as const) {
      expect(
        classifyDiscoveryCycle(
          summaryWith({
            status: "completed",
            result: { ...NOMINAL_DISCOVERY, continuity, stagedCount: 3, eligibleCount: 0, processedCount: 0, outcomes: {} },
          }),
        ),
      ).toBe("ok");
    }
  });

  test.each(["sweep_begin", "sweep_complete"] as const)(
    "prerequisite_failed at stage %s classifies as discovery_unavailable (never a silent 'ok')",
    (stage) => {
      expect(
        classifyDiscoveryCycle(
          summaryWith({ status: "completed", result: { outcome: "prerequisite_failed", stage, reason: "UNKNOWN" } }),
        ),
      ).toBe("discovery_unavailable");
    },
  );

  test("a sweep that listed candidates but did not advance the watermark is explicit: discovery_unavailable, never a silent 'ok'", () => {
    expect(
      classifyDiscoveryCycle(
        summaryWith({ status: "completed", result: { ...NOMINAL_DISCOVERY, continuityAdvanced: false, listedCount: 3 } }),
      ),
    ).toBe("discovery_unavailable");
  });

  test("an empty / unconfigured sweep (nothing listed) is not flagged just because the watermark did not move", () => {
    expect(
      classifyDiscoveryCycle(
        summaryWith({
          status: "completed",
          result: { ...NOMINAL_DISCOVERY, continuityAdvanced: false, listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} },
        }),
      ),
    ).toBe("ok");
  });

  test("the cycle summary carries only counts and fixed codes — no applicant or Zvoove identifiers", async () => {
    discoveryMock.mockResolvedValueOnce(NOMINAL_DISCOVERY);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const serialized = JSON.stringify(await runZvooveDiscoveryCycle());

    expect(serialized).not.toMatch(/@|resource|applicantId|personalnummer|email/i);
  });
});
