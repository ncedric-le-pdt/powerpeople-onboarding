import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { POST as remindersRoute } from "@/app/api/internal/document-reminders/run/route";
import { POST as testRoute } from "@/app/api/internal/lohn-rejection-notifications/test/route";
import { rejectDocumentAction } from "@/app/lohn/(dashboard)/applicants/[applicantId]/actions";

vi.mock("server-only", () => ({}));
const reminders = vi.fn();
vi.mock("@/lib/applicants/reminder-service", () => ({ runAutomaticReminders: () => reminders() }));
const sweep = vi.fn();
const deliver = vi.fn();
const testSend = vi.fn();
vi.mock("@/lib/lohn/rejection-branch-notification-service", () => ({
  runLohnRejectionNotificationSweep: (options: unknown) => sweep(options),
  deliverLohnRejectionNotification: (id: string) => deliver(id),
  sendLohnRejectionTestNotification: () => testSend(),
}));
const afterCallbacks: Array<() => unknown> = [];
vi.mock("next/server", () => ({ after: (fn: () => unknown) => afterCallbacks.push(fn) }));
const reject = vi.fn();
vi.mock("@/lib/lohn/review-service", () => ({ rejectLohnDocument: (...a: unknown[]) => reject(...a) }));
const session = vi.fn();
vi.mock("@/lib/lohn/session", () => ({ verifyLohnSession: () => session() }));
vi.mock("@/lib/staff-edit/service", () => ({}));

const request = (secret?: string) =>
  new Request("http://127.0.0.1/api", { method: "POST", headers: secret ? { authorization: `Bearer ${secret}` } : {} });

beforeEach(() => {
  vi.clearAllMocks();
  afterCallbacks.length = 0;
  process.env.DOCUMENT_REMINDER_CRON_SECRET = "secret";
  sweep.mockResolvedValue({ ok: true });
});
afterEach(() => {
  delete process.env.DOCUMENT_REMINDER_CRON_SECRET;
});

describe("document-reminders route", () => {
  test("keeps the reminder summary and adds the notification sweep, which runs afterwards", async () => {
    const order: string[] = [];
    reminders.mockImplementation(async () => {
      order.push("reminders");
      return { candidateCount: 1, sentCount: 1 };
    });
    sweep.mockImplementation(async () => {
      order.push("sweep");
      return { ok: false };
    });
    const response = await remindersRoute(request("secret"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ candidateCount: 1, sentCount: 1, branchRejectionNotifications: { ok: false } });
    expect(order).toEqual(["reminders", "sweep"]);
    const { sendBefore } = sweep.mock.calls[0][0] as { sendBefore: number };
    expect(sendBefore - Date.now()).toBeGreaterThan(80_000);
    expect(sendBefore - Date.now()).toBeLessThanOrEqual(90_000);
  });

  test("a failing reminder run still fails the request, and the sweep still ran", async () => {
    reminders.mockRejectedValue(new Error("reminders down"));
    await expect(remindersRoute(request("secret"))).rejects.toThrow("reminders down");
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  test("unauthorized requests run neither job", async () => {
    expect((await remindersRoute(request("wrong!"))).status).toBe(401);
    expect(reminders).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
  });
});

describe("test-email route", () => {
  test("requires the secret", async () => {
    expect((await testRoute(request())).status).toBe(401);
    expect((await testRoute(request("wrong!"))).status).toBe(401);
    delete process.env.DOCUMENT_REMINDER_CRON_SECRET;
    expect((await testRoute(request("secret"))).status).toBe(503);
    expect(testSend).not.toHaveBeenCalled();
  });

  test.each([
    [{ status: "accepted", messageId: "m" }, 200],
    [{ status: "rejected", code: "x" }, 502],
    [{ status: "not_configured", code: "MISSING_TEST_RECIPIENT" }, 503],
  ])("answers %o with %i", async (result, status) => {
    testSend.mockResolvedValue(result);
    expect((await testRoute(request("secret"))).status).toBe(status);
  });
});

describe("Lohn reject action", () => {
  test("schedules the notification only after a successful rejection, without waiting for it", async () => {
    session.mockResolvedValue({ valid: true, userId: "u" });
    const result = { success: true, notification: "sent", rejectionReason: "r" };
    reject.mockResolvedValue(result);
    expect(await rejectDocumentAction("a", "d", "r")).toBe(result);
    expect(deliver).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(deliver).toHaveBeenCalledWith("d");
  });

  test("a refused rejection or an invalid session schedules nothing", async () => {
    session.mockResolvedValue({ valid: true, userId: "u" });
    reject.mockResolvedValue({ success: false, error: "no" });
    await rejectDocumentAction("a", "d", "r");
    session.mockResolvedValue({ valid: false });
    await rejectDocumentAction("a", "d", "r");
    expect(afterCallbacks).toHaveLength(0);
  });
});
