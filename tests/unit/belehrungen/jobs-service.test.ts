import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock, sendEmailMock, modeMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  sendEmailMock: vi.fn(),
  modeMock: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));
vi.mock("@/lib/email/send-belehrung-invitation-email", () => ({ sendBelehrungInvitationEmail: sendEmailMock }));
vi.mock("@/lib/belehrungen/config", async () => {
  const actual = await vi.importActual<typeof import("@/lib/belehrungen/config")>("@/lib/belehrungen/config");
  return { ...actual, resolveBelehrungenSendMode: modeMock };
});

import { runBelehrungenJobs } from "@/lib/belehrungen/jobs-service";

const REMINDER = { kind: "reminder", applicant_id: "a1", ref_id: "inv-1", sequence: 1 };
const RENEWAL = { kind: "renewal", applicant_id: "a2", ref_id: "cyc-1", sequence: 2 };
const CLAIMED = (id: string) => ({
  data: [{ outcome: "claimed", send_id: id, recipient_email: "erika@example.invalid", first_name: "Erika", expires_at: "2099-01-01T00:00:00Z" }],
  error: null,
});

function rpcByName(handlers: Record<string, unknown>) {
  rpcMock.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    const value = handlers[name];
    return typeof value === "function" ? (value as (a: unknown) => unknown)(args) : (value ?? { data: null, error: { code: "X" } });
  });
}

beforeEach(() => {
  rpcMock.mockReset();
  sendEmailMock.mockReset();
  modeMock.mockReset();
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.invalid";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("gates", () => {
  test("off mode touches neither the database nor the provider", async () => {
    modeMock.mockReturnValue("off");
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ mode: "off", due: 0, sent: 0 });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("preview mode only counts due work: no claim, no email", async () => {
    modeMock.mockReturnValue("preview");
    rpcByName({ belehrung_job_list_due: { data: [REMINDER, RENEWAL], error: null } });
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ mode: "preview", due: 2, sent: 0 });
    expect(rpcMock.mock.calls.map((c) => c[0])).toEqual(["belehrung_job_list_due"]);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("live sending disabled in the database (P0005) stops the run without an email", async () => {
    modeMock.mockReturnValue("live");
    rpcByName({
      belehrung_job_list_due: { data: [REMINDER, RENEWAL], error: null },
      belehrung_job_claim_send: { data: null, error: { code: "P0005" } },
    });
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ sent: 0, stoppedEarly: true });
    expect(rpcMock.mock.calls.filter((c) => c[0] === "belehrung_job_claim_send")).toHaveLength(1);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });
});

describe("live run", () => {
  beforeEach(() => modeMock.mockReturnValue("live"));

  test("claims, sends and finalizes as sent; request keys are durable per reminder / renewal", async () => {
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m1" });
    rpcByName({
      belehrung_job_list_due: { data: [REMINDER, RENEWAL], error: null },
      belehrung_job_claim_send: (args: { p_ref_id: string }) => CLAIMED(`send-${args.p_ref_id}`),
      belehrung_job_finalize_send: { data: "recorded", error: null },
    });
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ due: 2, sent: 2, failed: 0, unknown: 0 });
    const claims = rpcMock.mock.calls.filter((c) => c[0] === "belehrung_job_claim_send").map((c) => c[1]);
    expect(claims.map((c) => c.p_request_key)).toEqual(["belehrung-reminder:inv-1:1", "belehrung-renewal:cyc-1"]);
    expect(sendEmailMock.mock.calls.map((c) => c[0].kind)).toEqual(["reminder", "initial"]);
    expect(sendEmailMock.mock.calls[0][0].idempotencyKey).toBe("belehrung-invitation:send-inv-1");
    const finalizes = rpcMock.mock.calls.filter((c) => c[0] === "belehrung_job_finalize_send").map((c) => c[1].p_outcome);
    expect(finalizes).toEqual(["sent", "sent"]);
  });

  test("a duplicate / not-due claim sends nothing", async () => {
    rpcByName({
      belehrung_job_list_due: { data: [REMINDER], error: null },
      belehrung_job_claim_send: { data: [{ outcome: "duplicate_request", send_id: "s" }], error: null },
    });
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ sent: 0, skipped: 1 });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("a provider rejection finalizes failed, an uncertain one unknown; neither is retried in the run", async () => {
    sendEmailMock
      .mockResolvedValueOnce({ status: "rejected", code: "X" })
      .mockResolvedValueOnce({ status: "unknown", code: "TIMEOUT" });
    rpcByName({
      belehrung_job_list_due: { data: [REMINDER, RENEWAL], error: null },
      belehrung_job_claim_send: CLAIMED("s"),
      belehrung_job_finalize_send: { data: "recorded", error: null },
    });
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ failed: 1, unknown: 1, sent: 0 });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  test("rate_limited stops the remaining items", async () => {
    rpcByName({
      belehrung_job_list_due: { data: [REMINDER, RENEWAL], error: null },
      belehrung_job_claim_send: { data: [{ outcome: "rate_limited" }], error: null },
    });
    const summary = await runBelehrungenJobs();
    expect(summary.stoppedEarly).toBe(true);
    expect(rpcMock.mock.calls.filter((c) => c[0] === "belehrung_job_claim_send")).toHaveLength(1);
  });

  test("logs only fixed strings and codes, never address or token", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "m1" });
    rpcByName({
      belehrung_job_list_due: { data: [REMINDER], error: null },
      belehrung_job_claim_send: CLAIMED("s"),
      belehrung_job_finalize_send: { data: null, error: { code: "40001" } },
    });
    await runBelehrungenJobs();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toMatch(/erika|example\.invalid|token/i);
  });
});

describe("automatic first invitation (initial)", () => {
  const INITIAL = { kind: "initial", applicant_id: "a3", ref_id: "a3", sequence: 2 };

  test("claims with the per-attempt request key, sends the initial email and records the confirmed send", async () => {
    modeMock.mockReturnValue("live");
    sendEmailMock.mockResolvedValue({ status: "accepted", messageId: "msg-1" });
    const finalizeMock = vi.fn(() => ({ data: "recorded", error: null }));
    const claimMock = vi.fn(() => CLAIMED("send-9"));
    rpcByName({
      belehrung_job_list_due: { data: [INITIAL], error: null },
      belehrung_job_claim_send: claimMock,
      belehrung_job_finalize_send: finalizeMock,
    });

    const summary = await runBelehrungenJobs();

    expect(summary).toMatchObject({ mode: "live", due: 1, sent: 1, failed: 0 });
    expect(claimMock).toHaveBeenCalledWith(
      expect.objectContaining({ p_kind: "initial", p_ref_id: "a3", p_request_key: "belehrung-initial:a3:2" }),
    );
    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ kind: "initial" }));
    expect(finalizeMock).toHaveBeenCalledWith(expect.objectContaining({ p_outcome: "sent" }));
  });

  test("an unknown provider outcome is recorded as unknown and never retried in the same run", async () => {
    modeMock.mockReturnValue("live");
    sendEmailMock.mockResolvedValue({ status: "unknown", code: "SEND_THREW" });
    const finalizeMock = vi.fn(() => ({ data: "recorded", error: null }));
    rpcByName({
      belehrung_job_list_due: { data: [INITIAL], error: null },
      belehrung_job_claim_send: CLAIMED("send-10"),
      belehrung_job_finalize_send: finalizeMock,
    });
    const summary = await runBelehrungenJobs();
    expect(summary).toMatchObject({ unknown: 1, sent: 0, failed: 0 });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(finalizeMock).toHaveBeenCalledWith(expect.objectContaining({ p_outcome: "unknown", p_error_code: "SEND_THREW" }));
  });

  test("a claim that is not due, in flight or without a usable email is skipped without an email", async () => {
    modeMock.mockReturnValue("live");
    for (const outcome of ["not_due", "in_flight", "missing_email", "invalid_email", "duplicate_request"]) {
      sendEmailMock.mockReset();
      rpcByName({
        belehrung_job_list_due: { data: [INITIAL], error: null },
        belehrung_job_claim_send: { data: [{ outcome, send_id: null, recipient_email: null, first_name: null, expires_at: null }], error: null },
      });
      const summary = await runBelehrungenJobs();
      expect(summary).toMatchObject({ skipped: 1, sent: 0 });
      expect(sendEmailMock).not.toHaveBeenCalled();
    }
  });
});
