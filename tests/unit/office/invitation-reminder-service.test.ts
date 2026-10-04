import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { rpcMock, sendEmailMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), sendEmailMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));
vi.mock("@/lib/email/send-invitation-reminder-email", () => ({ sendInvitationReminderEmail: sendEmailMock }));

import { sendInvitationReminder } from "@/lib/office/invitation-reminder-service";

const CANDIDATE = "aaaaaaaa-1111-1111-1111-111111111111";
const USER = "office-user-1";
const EXPIRES = "2026-10-07T10:00:00.000Z";

function claimed(variant: string) {
  return {
    data: [{ outcome: "claimed", reminder_id: "rem-1", variant, recipient_email: "eva@example.invalid", first_name: "Eva", expires_at: EXPIRES }],
    error: null,
  };
}

function rpcCalls(name: string) {
  return rpcMock.mock.calls.filter(([n]) => n === name);
}

beforeEach(() => {
  rpcMock.mockReset();
  sendEmailMock.mockReset();
  process.env.NEXT_PUBLIC_APP_URL = "https://bewerberbogen.power-people.eu";
});

describe("sendInvitationReminder", () => {
  test("claims with the session's user and branch, a token hash (never the raw token) and a ~3-day fresh expiry", async () => {
    rpcMock.mockResolvedValueOnce(claimed("start_existing")).mockResolvedValueOnce({ data: true, error: null });
    sendEmailMock.mockResolvedValue({ success: true });

    const before = Date.now();
    await sendInvitationReminder(CANDIDATE, USER, "Mannheim");

    const [, args] = rpcCalls("office_claim_invitation_reminder")[0];
    expect(args).toMatchObject({ p_inbound_candidate_id: CANDIDATE, p_office_user_id: USER, p_office_branch: "Mannheim" });
    expect(args.p_token_hash).toMatch(/^[0-9a-f]{64}$/);
    const expiresMs = new Date(args.p_fresh_expires_at).getTime();
    expect(expiresMs).toBeGreaterThanOrEqual(before + 3 * 86_400_000 - 1000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 3 * 86_400_000 + 1000);

    // The emailed link carries the raw token whose hash was stored.
    const { linkUrl } = sendEmailMock.mock.calls[0][0];
    const raw = decodeURIComponent(linkUrl.split("/onboarding/recover/")[1]);
    expect(createHash("sha256").update(raw).digest("hex")).toBe(args.p_token_hash);
  });

  test.each([
    ["start_existing", "start"],
    ["start_fresh", "start"],
    ["continue", "continue"],
  ])("variant %s sends the %s email through one send, finalized as sent", async (variant, emailVariant) => {
    rpcMock.mockResolvedValueOnce(claimed(variant)).mockResolvedValueOnce({ data: true, error: null });
    sendEmailMock.mockResolvedValue({ success: true });

    const outcome = await sendInvitationReminder(CANDIDATE, USER, "Mannheim");

    expect(outcome).toBe("sent");
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(sendEmailMock.mock.calls[0][0]).toMatchObject({
      variant: emailVariant,
      recipientEmail: "eva@example.invalid",
      firstName: "Eva",
      idempotencyKey: "invitation-reminder:rem-1",
    });
    expect(sendEmailMock.mock.calls[0][0].expiresAt).toEqual(new Date(EXPIRES));
    expect(rpcCalls("office_finalize_invitation_reminder")).toEqual([
      ["office_finalize_invitation_reminder", { p_reminder_id: "rem-1", p_office_user_id: USER, p_status: "sent" }],
    ]);
  });

  test.each(["onboarding_completed", "not_eligible", "invitation_not_sent", "email_corrected_resend_needed", "invalid_email", "duplicate"])(
    "%s: nothing is emailed and nothing is finalized",
    async (rejected) => {
      rpcMock.mockResolvedValueOnce({ data: [{ outcome: rejected, reminder_id: null, variant: null, recipient_email: null, first_name: null, expires_at: null }], error: null });

      expect(await sendInvitationReminder(CANDIDATE, USER, "Mannheim")).toBe(rejected);
      expect(sendEmailMock).not.toHaveBeenCalled();
      expect(rpcCalls("office_finalize_invitation_reminder")).toHaveLength(0);
    },
  );

  test("another branch / unknown candidate (P0002) is not_found, no email", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
    expect(await sendInvitationReminder(CANDIDATE, USER, "Hannover")).toBe("not_found");
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("a database error on claim is an error and sends nothing", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "XX000" } });
    expect(await sendInvitationReminder(CANDIDATE, USER, "Mannheim")).toBe("error");
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("send failure is finalized as failed and never as sent", async () => {
    rpcMock.mockResolvedValueOnce(claimed("start_fresh")).mockResolvedValueOnce({ data: true, error: null });
    sendEmailMock.mockResolvedValue({ success: false, code: "provider_error" });

    expect(await sendInvitationReminder(CANDIDATE, USER, "Mannheim")).toBe("send_failed");

    const finals = rpcCalls("office_finalize_invitation_reminder");
    expect(finals).toHaveLength(1);
    expect(finals[0][1].p_status).toBe("failed");
  });

  test("a bad link configuration fails the reminder without emailing", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    rpcMock.mockResolvedValueOnce(claimed("start_fresh")).mockResolvedValueOnce({ data: true, error: null });

    expect(await sendInvitationReminder(CANDIDATE, USER, "Mannheim")).toBe("send_failed");
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcCalls("office_finalize_invitation_reminder")[0][1].p_status).toBe("failed");
  });

  test("email sent but the history record could not be finalized: reported honestly, not as a plain success", async () => {
    rpcMock.mockResolvedValueOnce(claimed("continue")).mockResolvedValueOnce({ data: false, error: null });
    sendEmailMock.mockResolvedValue({ success: true });

    expect(await sendInvitationReminder(CANDIDATE, USER, "Mannheim")).toBe("sent_unrecorded");
  });

  test("never touches the automatic reminder RPCs", async () => {
    rpcMock.mockResolvedValueOnce(claimed("start_existing")).mockResolvedValueOnce({ data: true, error: null });
    sendEmailMock.mockResolvedValue({ success: true });

    await sendInvitationReminder(CANDIDATE, USER, "Mannheim");

    expect(rpcMock.mock.calls.map(([n]) => n).sort()).toEqual(["office_claim_invitation_reminder", "office_finalize_invitation_reminder"]);
  });
});
