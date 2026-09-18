import { describe, expect, test, vi } from "vitest";
import { runZvooveOnboardingCycle, classifyOnboardingCycle, type ZvooveOnboardingCycleSummary } from "@/lib/zvoove/onboarding-cycle";

vi.mock("server-only", () => ({}));

const ingestionMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/ingestion-service", () => ({
  runZvooveInboundIngestion: (...args: unknown[]) => ingestionMock(...args),
}));

const processingMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/processing-service", () => ({
  runZvooveInboundProcessingPass: (...args: unknown[]) => processingMock(...args),
}));

const invitationsMock = vi.fn();
vi.mock("@/lib/zvoove/invitation/processing-service", () => ({
  runZvooveInvitationProcessingPass: (...args: unknown[]) => invitationsMock(...args),
}));

const NOMINAL_INGESTION = { outcome: "completed", discovered: 2, pagesRead: 1, advancedTo: "2026-01-01T00:00:00.000Z" };
const NOMINAL_PROCESSING = { attempted: 2, outcomes: { imported: 2 } };
const NOMINAL_INVITATIONS = { configured: true, reconciledCount: 2, attempted: 2, outcomes: { sent: 2 } };

describe("runZvooveOnboardingCycle", () => {
  test("calls ingestion, then processing, then invitations, in that exact order", async () => {
    const order: string[] = [];
    ingestionMock.mockImplementationOnce(async () => {
      order.push("ingestion");
      return NOMINAL_INGESTION;
    });
    processingMock.mockImplementationOnce(async () => {
      order.push("processing");
      return NOMINAL_PROCESSING;
    });
    invitationsMock.mockImplementationOnce(async () => {
      order.push("invitations");
      return NOMINAL_INVITATIONS;
    });

    await runZvooveOnboardingCycle();

    expect(order).toEqual(["ingestion", "processing", "invitations"]);
  });

  test("a nominal cycle reports all three stages as completed with their real results", async () => {
    ingestionMock.mockResolvedValueOnce(NOMINAL_INGESTION);
    processingMock.mockResolvedValueOnce(NOMINAL_PROCESSING);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveOnboardingCycle();

    expect(summary).toEqual({
      ingestion: { status: "completed", result: NOMINAL_INGESTION },
      processing: { status: "completed", result: NOMINAL_PROCESSING },
      invitations: { status: "completed", result: NOMINAL_INVITATIONS },
    });
  });

  test("an ingestion failure (documented outcome, not a throw) does not prevent processing/invitations from running", async () => {
    ingestionMock.mockResolvedValueOnce({ outcome: "failed", reason: "timeout", pagesRead: 0 });
    processingMock.mockResolvedValueOnce(NOMINAL_PROCESSING);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveOnboardingCycle();

    expect(processingMock).toHaveBeenCalledTimes(1);
    expect(invitationsMock).toHaveBeenCalledTimes(1);
    expect(summary.processing).toEqual({ status: "completed", result: NOMINAL_PROCESSING });
    expect(summary.invitations).toEqual({ status: "completed", result: NOMINAL_INVITATIONS });
  });

  test("an ingestion throw does not prevent processing/invitations from running, and is reduced to a safe errorName", async () => {
    ingestionMock.mockImplementationOnce(() => {
      throw new TypeError("boom — should never appear in the summary");
    });
    processingMock.mockResolvedValueOnce(NOMINAL_PROCESSING);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveOnboardingCycle();

    expect(summary.ingestion).toEqual({ status: "threw", errorName: "TypeError" });
    expect(JSON.stringify(summary)).not.toContain("should never appear");
    expect(processingMock).toHaveBeenCalledTimes(1);
    expect(invitationsMock).toHaveBeenCalledTimes(1);
  });

  test("a processing throw does not prevent invitations from running; ingestion's own result is untouched", async () => {
    ingestionMock.mockResolvedValueOnce(NOMINAL_INGESTION);
    processingMock.mockImplementationOnce(() => {
      throw new Error("processing exploded");
    });
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveOnboardingCycle();

    expect(summary.ingestion).toEqual({ status: "completed", result: NOMINAL_INGESTION });
    expect(summary.processing).toEqual({ status: "threw", errorName: "Error" });
    expect(invitationsMock).toHaveBeenCalledTimes(1);
    expect(summary.invitations).toEqual({ status: "completed", result: NOMINAL_INVITATIONS });
  });

  test("an invitations throw is represented safely and never undoes/alters ingestion or processing results", async () => {
    ingestionMock.mockResolvedValueOnce(NOMINAL_INGESTION);
    processingMock.mockResolvedValueOnce(NOMINAL_PROCESSING);
    invitationsMock.mockImplementationOnce(() => {
      throw new Error("invitations exploded");
    });

    const summary = await runZvooveOnboardingCycle();

    expect(summary.ingestion).toEqual({ status: "completed", result: NOMINAL_INGESTION });
    expect(summary.processing).toEqual({ status: "completed", result: NOMINAL_PROCESSING });
    expect(summary.invitations).toEqual({ status: "threw", errorName: "Error" });
  });

  test("a non-Error throw (e.g. a string) is reduced to UNKNOWN, never the thrown value itself", async () => {
    ingestionMock.mockImplementationOnce(() => {
      throw "a raw string throw";
    });
    processingMock.mockResolvedValueOnce(NOMINAL_PROCESSING);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveOnboardingCycle();

    expect(summary.ingestion).toEqual({ status: "threw", errorName: "UNKNOWN" });
  });

  test("the aggregate summary never contains PII regardless of stage outcomes", async () => {
    ingestionMock.mockResolvedValueOnce(NOMINAL_INGESTION);
    processingMock.mockResolvedValueOnce(NOMINAL_PROCESSING);
    invitationsMock.mockResolvedValueOnce(NOMINAL_INVITATIONS);

    const summary = await runZvooveOnboardingCycle();
    const serialized = JSON.stringify(summary);

    expect(serialized).not.toMatch(/@/); // no email-shaped value
    expect(serialized).not.toMatch(/applicant|personalnummer|firstName|lastName|email/i);
  });
});

describe("classifyOnboardingCycle", () => {
  function summaryWith(overrides: Partial<ZvooveOnboardingCycleSummary>): ZvooveOnboardingCycleSummary {
    return {
      ingestion: { status: "completed", result: NOMINAL_INGESTION as never },
      processing: { status: "completed", result: NOMINAL_PROCESSING },
      invitations: { status: "completed", result: NOMINAL_INVITATIONS },
      ...overrides,
    };
  }

  test("a fully nominal cycle classifies as ok", () => {
    expect(classifyOnboardingCycle(summaryWith({}))).toBe("ok");
  });

  test("ingestion failed with reason=configuration_error classifies as configuration_missing", () => {
    const summary = summaryWith({
      ingestion: { status: "completed", result: { outcome: "failed", reason: "configuration_error", pagesRead: 0 } as never },
    });
    expect(classifyOnboardingCycle(summary)).toBe("configuration_missing");
  });

  test("invitations.configured=false classifies as configuration_missing", () => {
    const summary = summaryWith({
      invitations: { status: "completed", result: { configured: false, reconciledCount: 0, attempted: 0, outcomes: {} } },
    });
    expect(classifyOnboardingCycle(summary)).toBe("configuration_missing");
  });

  test("ingestion outcome=not_activated classifies as ok, not a failure", () => {
    const summary = summaryWith({
      ingestion: { status: "completed", result: { outcome: "not_activated" } as never },
    });
    expect(classifyOnboardingCycle(summary)).toBe("ok");
  });

  test("ingestion outcome=lease_busy classifies as ok, not a failure", () => {
    const summary = summaryWith({
      ingestion: { status: "completed", result: { outcome: "lease_busy" } as never },
    });
    expect(classifyOnboardingCycle(summary)).toBe("ok");
  });

  test("ingestion failed with a non-config reason (e.g. timeout) classifies as ok", () => {
    const summary = summaryWith({
      ingestion: { status: "completed", result: { outcome: "failed", reason: "timeout", pagesRead: 1 } as never },
    });
    expect(classifyOnboardingCycle(summary)).toBe("ok");
  });

  test("any stage having thrown classifies as unexpected_error", () => {
    const summary = summaryWith({ processing: { status: "threw", errorName: "Error" } });
    expect(classifyOnboardingCycle(summary)).toBe("unexpected_error");
  });

  test("unexpected_error takes precedence over a simultaneous configuration_missing condition", () => {
    const summary = summaryWith({
      ingestion: { status: "threw", errorName: "TypeError" },
      invitations: { status: "completed", result: { configured: false, reconciledCount: 0, attempted: 0, outcomes: {} } },
    });
    expect(classifyOnboardingCycle(summary)).toBe("unexpected_error");
  });
});
