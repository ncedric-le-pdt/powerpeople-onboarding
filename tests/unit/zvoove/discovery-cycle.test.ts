import { describe, expect, test, vi } from "vitest";
import { runZvooveDiscoveryCycle } from "@/lib/zvoove/discovery-cycle";

vi.mock("server-only", () => ({}));

const discoveryMock = vi.fn();
vi.mock("@/lib/zvoove/inbound/discovery-sweep-service", () => ({
  runZvooveCandidateListDiscoverySweep: (...args: unknown[]) => discoveryMock(...args),
}));

const invitationsMock = vi.fn();
vi.mock("@/lib/zvoove/invitation/processing-service", () => ({
  runZvooveInvitationProcessingPass: (...args: unknown[]) => invitationsMock(...args),
}));

const NOMINAL_DISCOVERY = { listedCount: 1, eligibleCount: 1, processedCount: 1, outcomes: { imported: 1 } };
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
    discoveryMock.mockResolvedValueOnce({ listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} });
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
