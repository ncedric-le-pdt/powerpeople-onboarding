import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { sessionMock, attemptMock, bulkMock, targetsMock, correctMock, modeMock, resolveMock } = vi.hoisted(() => ({
  sessionMock: vi.fn(),
  attemptMock: vi.fn(),
  bulkMock: vi.fn(),
  targetsMock: vi.fn(),
  correctMock: vi.fn(),
  modeMock: vi.fn(() => "preview"),
  resolveMock: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: sessionMock }));
vi.mock("@/lib/belehrungen/config", () => ({ resolveBelehrungenSendMode: modeMock }));
vi.mock("@/lib/office/belehrung-invitation-service", () => ({
  attemptBelehrungInvitation: attemptMock,
  attemptBulkBelehrungInvitations: bulkMock,
  getBelehrungInvitationTargets: targetsMock,
  correctBelehrungInvitationEmail: correctMock,
  resolveBelehrungUnknownSend: resolveMock,
}));

import {
  correctInvitationEmailAction,
  getInvitationTargetsAction,
  resolveUnknownSendAction,
  sendInvitationsAction,
} from "@/app/office/(dashboard)/belehrungen/actions";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const KEY = "99999999-9999-4999-8999-999999999999";

beforeEach(() => {
  [sessionMock, attemptMock, bulkMock, targetsMock, correctMock, resolveMock].forEach((m) => m.mockReset());
  sessionMock.mockResolvedValue({ valid: true, userId: "office-1", branch: "Mannheim" });
});

describe("authorization", () => {
  test("every action refuses an invalid Office session before doing anything", async () => {
    sessionMock.mockResolvedValue({ valid: false });
    const results = await Promise.all([
      getInvitationTargetsAction([ID_A]),
      sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY }),
      correctInvitationEmailAction(ID_A, "a@example.invalid"),
    ]);
    for (const result of results) expect(result.success).toBe(false);
    for (const mock of [attemptMock, bulkMock, targetsMock, correctMock]) expect(mock).not.toHaveBeenCalled();
  });

  test("the branch and user always come from the verified session, never from the client", async () => {
    attemptMock.mockResolvedValue({ outcome: "sent" });
    await sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY, officeBranch: "Hannover", officeUserId: "evil" } as never);
    expect(attemptMock.mock.calls[0][0]).toMatchObject({ officeUserId: "office-1", officeBranch: "Mannheim" });
  });
});

describe("input validation", () => {
  test.each([
    [{ applicantIds: [], kind: "initial", requestKey: KEY }],
    [{ applicantIds: ["not-a-uuid"], kind: "initial", requestKey: KEY }],
    [{ applicantIds: [ID_A], kind: "weird", requestKey: KEY }],
    [{ applicantIds: [ID_A], kind: "initial", requestKey: "short" }],
    [{ applicantIds: [ID_A, ID_B], kind: "resend", requestKey: KEY }],
    [{ applicantIds: [ID_A, ID_B], kind: "reminder", requestKey: KEY }],
    [null],
  ])("rejects %j without touching the service", async (input) => {
    const result = await sendInvitationsAction(input as never);
    expect(result.success).toBe(false);
    expect(attemptMock).not.toHaveBeenCalled();
    expect(bulkMock).not.toHaveBeenCalled();
  });

  test("a bulk submission above the cap is refused as a whole", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`);
    const result = await sendInvitationsAction({ applicantIds: ids, kind: "initial", requestKey: KEY });
    expect(result).toMatchObject({ success: false });
    expect(bulkMock).not.toHaveBeenCalled();
    expect((await getInvitationTargetsAction(ids)).success).toBe(false);
    expect(targetsMock).not.toHaveBeenCalled();
  });

  test("duplicate ids are collapsed before sending", async () => {
    attemptMock.mockResolvedValue({ outcome: "sent" });
    await sendInvitationsAction({ applicantIds: [ID_A, ID_A.toUpperCase()], kind: "initial", requestKey: KEY });
    expect(attemptMock).toHaveBeenCalledTimes(1);
    expect(bulkMock).not.toHaveBeenCalled();
  });
});

describe("single and bulk results", () => {
  test("single send maps the outcome and counts it", async () => {
    attemptMock.mockResolvedValue({ outcome: "sent" });
    const result = await sendInvitationsAction({ applicantIds: [ID_A], kind: "resend", requestKey: KEY });
    expect(result).toMatchObject({ success: true, summary: { successful: 1, skipped: 0, failed: 0 } });
    expect(attemptMock.mock.calls[0][0]).toMatchObject({ kind: "resend", requestKey: `${KEY}:resend:${ID_A}` });
  });

  test("bulk returns successful / skipped / failed counts and per-employee messages", async () => {
    bulkMock.mockResolvedValue([
      { applicantId: ID_A, result: { outcome: "sent" } },
      { applicantId: ID_B, result: { outcome: "missing_email" } },
      { applicantId: "33333333-3333-4333-8333-333333333333", result: { outcome: "delivery_failed" } },
      { applicantId: "44444444-4444-4444-8444-444444444444", result: { outcome: "delivery_unknown" } },
    ]);
    const result = await sendInvitationsAction({
      applicantIds: [ID_A, ID_B, "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"],
      kind: "initial",
      requestKey: KEY,
    });
    expect(result).toMatchObject({ success: true, summary: { successful: 1, skipped: 1, failed: 2 } });
    if (result.success) expect(result.rows[1].message).toBe("Keine E-Mail-Adresse");
    expect(bulkMock.mock.calls[0][0].bulkRequestKey).toBe(`${KEY}:initial`);
  });

  test("the cooldown message tells staff how long to wait", async () => {
    attemptMock.mockResolvedValue({ outcome: "cooldown", retryAfterSeconds: 421 });
    const result = await sendInvitationsAction({ applicantIds: [ID_A], kind: "reminder", requestKey: KEY });
    expect(result.success && result.rows[0].message).toBe("Wartezeit aktiv: Eine weitere E-Mail ist in 8 Minuten möglich.");
    expect(result.success && result.summary).toEqual({ successful: 0, skipped: 1, failed: 0 });
  });

  test("preview mode and disabled sending are skipped / successful correctly (never a failure)", async () => {
    attemptMock.mockResolvedValue({ outcome: "sending_disabled" });
    const off = await sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY });
    expect(off.success && off.summary).toEqual({ successful: 0, skipped: 1, failed: 0 });
  });

  test("a thrown service error is a generic failure without details", async () => {
    attemptMock.mockRejectedValue(new Error("boom with erika@example.invalid"));
    const result = await sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY });
    expect(result).toEqual({ success: false, error: expect.not.stringContaining("erika") });
  });
});

describe("email correction action", () => {
  test("validates and normalizes the address server-side", async () => {
    correctMock.mockResolvedValue({ outcome: "corrected", invitationRevoked: true });
    const result = await correctInvitationEmailAction(ID_A, "  NEU@Example.invalid ");
    expect(correctMock.mock.calls[0][0]).toMatchObject({ applicantId: ID_A, newEmail: "neu@example.invalid", officeUserId: "office-1" });
    expect(result).toMatchObject({ success: true, message: expect.stringContaining("widerrufen") });
  });

  test.each(["", "kein-at", "a@b", "x".repeat(300) + "@example.invalid"])("rejects %j before the service", async (email) => {
    const result = await correctInvitationEmailAction(ID_A, email);
    expect(result.success).toBe(false);
    expect(correctMock).not.toHaveBeenCalled();
  });

  test("rejects a malformed applicant id", async () => {
    expect((await correctInvitationEmailAction("nope", "a@example.invalid")).success).toBe(false);
    expect(correctMock).not.toHaveBeenCalled();
  });

  test("a send in flight is reported", async () => {
    correctMock.mockResolvedValue({ outcome: "in_flight", invitationRevoked: false });
    expect((await correctInvitationEmailAction(ID_A, "a@example.invalid")).success).toBe(false);
  });
});

describe("targets action", () => {
  test("reports the mode and the number of employees that were not found", async () => {
    targetsMock.mockResolvedValue([{ applicantId: ID_A }]);
    const result = await getInvitationTargetsAction([ID_A, ID_B]);
    expect(result).toMatchObject({ success: true, mode: "preview", notFoundCount: 1, max: 50 });
  });
});

describe("historical (paper) confirmation", () => {
  test("a single initial invitation passes the explicit confirmation through", async () => {
    attemptMock.mockResolvedValue({ outcome: "sent" });
    await sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY, historicalConfirmed: true });
    expect(attemptMock.mock.calls[0][0]).toMatchObject({ historicalConfirmed: true });
  });

  test("without it, or with anything but literally true, the invitation is not confirmed", async () => {
    attemptMock.mockResolvedValue({ outcome: "historical_unconfirmed" });
    await sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY });
    await sendInvitationsAction({ applicantIds: [ID_A], kind: "initial", requestKey: KEY, historicalConfirmed: "true" as never });
    expect(attemptMock.mock.calls[0][0]).toMatchObject({ historicalConfirmed: false });
    expect(attemptMock.mock.calls[1][0]).toMatchObject({ historicalConfirmed: false });
  });

  test("a bulk never receives the confirmation, even when the client sends it", async () => {
    bulkMock.mockResolvedValue([
      { applicantId: ID_A, result: { outcome: "historical_unconfirmed" } },
      { applicantId: ID_B, result: { outcome: "sent" } },
    ]);
    const result = await sendInvitationsAction({ applicantIds: [ID_A, ID_B], kind: "initial", requestKey: KEY, historicalConfirmed: true });
    expect(bulkMock.mock.calls[0][0]).not.toHaveProperty("historicalConfirmed");
    expect(attemptMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, summary: { successful: 1, skipped: 1, failed: 0 } });
  });

  test("a resend or reminder never carries the confirmation", async () => {
    attemptMock.mockResolvedValue({ outcome: "sent" });
    await sendInvitationsAction({ applicantIds: [ID_A], kind: "resend", requestKey: KEY, historicalConfirmed: true });
    expect(attemptMock.mock.calls[0][0]).toMatchObject({ kind: "resend", historicalConfirmed: false });
  });
});

describe("resolveUnknownSendAction", () => {
  test("refuses an invalid session and malformed input before calling the service", async () => {
    sessionMock.mockResolvedValue({ valid: false });
    expect((await resolveUnknownSendAction({ applicantId: ID_A, sendId: ID_B, resolution: "delivered" })).success).toBe(false);
    sessionMock.mockResolvedValue({ valid: true, userId: "office-1", branch: "Mannheim" });
    expect((await resolveUnknownSendAction({ applicantId: "x", sendId: ID_B, resolution: "delivered" })).success).toBe(false);
    expect((await resolveUnknownSendAction({ applicantId: ID_A, sendId: ID_B, resolution: "retry" as never })).success).toBe(false);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  test("user and branch come from the session; outcomes map to messages", async () => {
    resolveMock.mockResolvedValue("not_delivered");
    const ok = await resolveUnknownSendAction({ applicantId: ID_A, sendId: ID_B, resolution: "not_delivered" });
    expect(ok.success).toBe(true);
    expect(resolveMock).toHaveBeenCalledWith({
      applicantId: ID_A,
      sendId: ID_B,
      resolution: "not_delivered",
      officeUserId: "office-1",
      officeBranch: "Mannheim",
    });
    resolveMock.mockResolvedValue("not_unknown");
    expect((await resolveUnknownSendAction({ applicantId: ID_A, sendId: ID_B, resolution: "delivered" })).success).toBe(false);
    resolveMock.mockResolvedValue("error");
    expect((await resolveUnknownSendAction({ applicantId: ID_A, sendId: ID_B, resolution: "delivered" })).success).toBe(false);
  });
});
