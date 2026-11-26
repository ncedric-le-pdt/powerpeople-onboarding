import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  deliverLohnRejectionNotification,
  runLohnRejectionNotificationSweep,
  sendLohnRejectionTestNotification,
} from "@/lib/lohn/rejection-branch-notification-service";
import { EMAIL_TEMPLATE_VERSION } from "@/lib/email/deliver";

vi.mock("server-only", () => ({}));
const rpcMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));
const sendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: sendMock };
  },
}));

const ROW = {
  notification_id: "n-1",
  claim_token: "c-1",
  generation: 1,
  applicant_id: "11111111-1111-1111-1111-111111111111",
  branch: "Mannheim",
  applicant_first_name: "Erika",
  applicant_last_name: "Mustermann",
  document_type: "residence_permit",
  document_side: "back",
  rejection_reason: "Geheimer Grund",
  rejected_by_name: "Lena Lohn",
  rejected_at: "2026-11-26T13:32:00Z",
  payload: null,
};

type Rpc = { data?: unknown; error?: { code: string } | null };

/** A fake of the four database functions. `claims` are handed out in order. */
function database(options: { claims?: unknown[]; begin?: (payload: unknown) => Rpc; settle?: Rpc; counts?: object } = {}) {
  const claims = [...(options.claims ?? [ROW])];
  rpcMock.mockImplementation(async (name: string, args?: Record<string, unknown>) => {
    if (name === "lohn_rejection_notification_claim") {
      const next = claims.shift();
      return { data: next ? [next] : [], error: null };
    }
    if (name === "lohn_rejection_notification_begin_send") {
      return { error: null, ...(options.begin?.(args!.p_payload) ?? { data: args!.p_payload }) };
    }
    if (name === "lohn_rejection_notification_settle") return { data: true, error: null, ...options.settle };
    return { data: [options.counts ?? { unknown_count: 0, failed_count: 0, blocked_count: 0 }], error: null };
  });
}

const calls = (name: string) => rpcMock.mock.calls.filter(([n]) => n === `lohn_rejection_notification_${name}`).map((c) => c[1]);

const ORIGINAL_ENV = { ...process.env };
let logs: unknown[][];

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
  process.env.RESEND_API_KEY = "test-key";
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.invalid/";
  delete process.env.EMAIL_REPLY_TO;
  delete process.env.LOHN_REJECTION_NOTIFICATION_TEST_RECIPIENT;
  logs = [];
  vi.spyOn(console, "info").mockImplementation((...a) => void logs.push(a));
  vi.spyOn(console, "error").mockImplementation((...a) => void logs.push(a));
  sendMock.mockResolvedValue({ data: { id: "msg-1" }, error: null });
});
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("deliverLohnRejectionNotification", () => {
  test("freezes the message, sends it to the branch with a stable key and records acceptance", async () => {
    database();
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("accepted");

    expect(calls("claim")).toEqual([{ p_applicant_document_id: "doc-1" }]);
    const frozen = calls("begin_send")[0]!.p_payload as Record<string, string>;
    expect(frozen.to).toBe("mannheim@power-people.eu");
    expect(frozen.subject).toBe("Dokument abgelehnt – Erika Mustermann");
    expect(frozen.text).toContain("Aufenthaltstitel – Rückseite");
    expect(frozen.text).toContain("26.11.2026, 14:32 Uhr");
    expect(frozen.text).toContain("https://app.example.invalid/office/applicants/11111111-1111-1111-1111-111111111111");

    const [payload, options] = sendMock.mock.calls[0];
    expect(payload).toMatchObject({
      to: "mannheim@power-people.eu",
      from: "Power People <onboarding@example.invalid>",
      subject: frozen.subject,
      html: frozen.html,
      text: frozen.text,
    });
    expect(payload.attachments).toBeUndefined();
    expect(options).toEqual({ idempotencyKey: "lohn-rejection-branch/n-1/1" });
    expect(calls("settle")[0]).toMatchObject({ p_outcome: "accepted", p_provider_message_id: "msg-1", p_claim_token: "c-1" });
  });

  test("a later attempt sends exactly the stored message, whatever the current configuration says", async () => {
    const stored = {
      to: "berlin@power-people.eu",
      from: "Power People <old@example.invalid>",
      replyTo: "reply@example.invalid",
      subject: "Dokument abgelehnt – Alt",
      html: "<p>alt</p>",
      text: "alt",
      templateVersion: "2026-01-v1",
    };
    process.env.RECOVERY_EMAIL_FROM = "new@example.invalid";
    process.env.NEXT_PUBLIC_APP_URL = "https://other.example.invalid";
    // Branch and facts differ from the stored message on purpose.
    database({ claims: [{ ...ROW, payload: stored, generation: 2 }] });

    await deliverLohnRejectionNotification("doc-1");

    const [payload, options] = sendMock.mock.calls[0];
    expect(payload).toMatchObject({
      to: stored.to,
      from: stored.from,
      replyTo: stored.replyTo,
      subject: stored.subject,
      html: stored.html,
      text: stored.text,
    });
    expect(payload.tags).toContainEqual({ name: "template_version", value: "2026-01-v1" });
    expect(options).toEqual({ idempotencyKey: "lohn-rejection-branch/n-1/2" });
    expect(EMAIL_TEMPLATE_VERSION).not.toBe("2026-01-v1");
  });

  test("sends what the database returns, not its own candidate", async () => {
    database({ begin: (p) => ({ data: { ...(p as object), subject: "Stored subject" } }) });
    await deliverLohnRejectionNotification("doc-1");
    expect(sendMock.mock.calls[0][0].subject).toBe("Stored subject");
  });

  test.each([
    [{ ...ROW, branch: null }, "BRANCH_MISSING"],
    [{ ...ROW, branch: "Hamburg" }, "BRANCH_UNMAPPED"],
    [{ ...ROW, rejection_reason: null }, "INCOMPLETE_FACTS"],
  ])("blocks without sending (%#)", async (row, code) => {
    database({ claims: [row] });
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("blocked");
    expect(sendMock).not.toHaveBeenCalled();
    expect(calls("begin_send")).toHaveLength(0);
    expect(calls("settle")[0]).toMatchObject({ p_outcome: "blocked", p_error_code: code });
    expect(logs.flat()).toContainEqual({ notificationId: "n-1", outcome: "blocked", code });
  });

  test.each([
    ["RECOVERY_EMAIL_FROM", "MISSING_SENDER_CONFIG"],
    ["NEXT_PUBLIC_APP_URL", "MISSING_APP_URL"],
  ])("missing %s is retryable and sends nothing", async (variable, code) => {
    delete process.env[variable];
    database();
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("rejected");
    expect(sendMock).not.toHaveBeenCalled();
    expect(calls("settle")[0]).toMatchObject({ p_outcome: "rejected", p_error_code: code });
  });

  test.each([
    [{ name: "rate_limit_exceeded", statusCode: 429 }, "rejected"],
    [{ name: "validation_error", statusCode: 422 }, "rejected"],
    [{ name: "daily_quota_exceeded", statusCode: 429 }, "rejected"],
    [{ name: "monthly_quota_exceeded", statusCode: 429 }, "rejected"],
    [{ name: "invalid_api_key", statusCode: 403 }, "rejected"],
    [{ name: "application_error", statusCode: null }, "unknown"],
    [{ name: "internal_server_error", statusCode: 500 }, "unknown"],
    [{ name: "concurrent_idempotent_requests", statusCode: 409 }, "unknown"],
    [{ name: "invalid_idempotent_request", statusCode: 409 }, "unknown"],
    [{ name: "something_new", statusCode: 400 }, "unknown"],
  ])("provider error %o is recorded as %s", async (error, outcome) => {
    database();
    sendMock.mockResolvedValue({ data: null, error: { ...error, message: "x" } });
    expect(await deliverLohnRejectionNotification("doc-1")).toBe(outcome);
    expect(calls("settle")[0]).toMatchObject({ p_outcome: outcome });
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  test("a thrown send is unknown", async () => {
    database();
    sendMock.mockRejectedValue(new Error("socket"));
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("unknown");
  });

  test("sends nothing when the claim is lost or the switch went off before the send", async () => {
    database({ begin: () => ({ data: null }) });
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("skipped");
    expect(sendMock).not.toHaveBeenCalled();
    expect(calls("settle")).toHaveLength(0);
  });

  test("sends nothing when the send marker cannot be written", async () => {
    database({ begin: () => ({ data: null, error: { code: "XX000" } }) });
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("error");
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("nothing due: no send", async () => {
    database({ claims: [] });
    expect(await deliverLohnRejectionNotification("doc-1")).toBe("none");
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("never throws, also when the database client itself fails", async () => {
    rpcMock.mockRejectedValue(new Error("down"));
    await expect(deliverLohnRejectionNotification("doc-1")).resolves.toBe("error");
  });

  test("logs no name, reason, address or link, also when recording the outcome fails", async () => {
    database({ settle: { data: null, error: { code: "XX000" } } });
    sendMock.mockResolvedValue({ data: null, error: { name: "validation_error", statusCode: 422, message: "mannheim@power-people.eu" } });
    await deliverLohnRejectionNotification("doc-1");
    expect(JSON.stringify(logs)).not.toMatch(/Erika|Mustermann|Geheimer|Lena|@|https:/);
  });
});

describe("runLohnRejectionNotificationSweep", () => {
  test("maintains first, then sends due rows one claim at a time", async () => {
    database({ claims: [ROW, { ...ROW, notification_id: "n-2" }] });
    expect(await runLohnRejectionNotificationSweep()).toEqual({
      ok: true,
      attempted: 2,
      accepted: 2,
      needsAttention: { unknown: 0, failed: 0, blocked: 0 },
    });
    expect(rpcMock.mock.calls[0][0]).toBe("lohn_rejection_notification_maintain");
    expect(calls("claim")[0]).toEqual({ p_applicant_document_id: null });
  });

  test("stops at the batch limit", async () => {
    database({ claims: Array.from({ length: 25 }, (_, i) => ({ ...ROW, notification_id: `n-${i}` })) });
    expect((await runLohnRejectionNotificationSweep()).attempted).toBe(10);
  });

  test("past the caller's send cutoff it still maintains but starts no send", async () => {
    database();
    const summary = await runLohnRejectionNotificationSweep({ sendBefore: Date.now() - 1 });
    expect(summary).toMatchObject({ ok: true, attempted: 0 });
    expect(rpcMock.mock.calls.map(([name]) => name)).toEqual(["lohn_rejection_notification_maintain"]);
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("reports and logs rows waiting for a person", async () => {
    database({ claims: [], counts: { unknown_count: 1, failed_count: 2, blocked_count: 3 } });
    const summary = await runLohnRejectionNotificationSweep();
    expect(summary.needsAttention).toEqual({ unknown: 1, failed: 2, blocked: 3 });
    expect(logs).toContainEqual(["Lohn rejection branch notifications need manual attention", summary.needsAttention]);
  });

  test("a missing migration or a thrown client is reported, never thrown", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "PGRST202" } });
    expect((await runLohnRejectionNotificationSweep()).ok).toBe(false);
    rpcMock.mockRejectedValue(new Error("down"));
    expect((await runLohnRejectionNotificationSweep()).ok).toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe("controlled test email", () => {
  test("does nothing without a configured test mailbox", async () => {
    expect(await sendLohnRejectionTestNotification()).toEqual({ status: "not_configured", code: "MISSING_TEST_RECIPIENT" });
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("goes only to the test mailbox, is marked as a test and touches no database function", async () => {
    process.env.LOHN_REJECTION_NOTIFICATION_TEST_RECIPIENT = "tester@example.invalid";
    expect(await sendLohnRejectionTestNotification()).toEqual({ status: "accepted", messageId: "msg-1" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0][0].to).toBe("tester@example.invalid");
    expect(sendMock.mock.calls[0][0].subject).toBe("[TEST] Dokument abgelehnt – Test Bewerbung");
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
