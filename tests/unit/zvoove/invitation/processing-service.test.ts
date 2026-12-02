import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import {
  processZvooveInvitation,
  runZvooveInvitationProcessingPass,
  checkZvooveInvitationEmailConfig,
} from "@/lib/zvoove/invitation/processing-service";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
const fromMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, from: fromMock }),
}));

// token-service.ts and reconciliation-service.ts are deliberately left
// unmocked here — both call createAdminClient() themselves, so they
// flow through the exact same rpcMock as everything else in this file,
// exactly like the T4 processing-service unit test lets its own
// sibling-module RPC calls flow through its shared mock. Only the
// genuinely external side effect (the Resend send) is mocked.
const sendEmailMock = vi.fn();
vi.mock("@/lib/email/send-zvoove-invitation-email", () => ({
  sendZvooveInvitationEmail: (...args: unknown[]) => sendEmailMock(...args),
}));

const ORIGINAL_ENV = { ...process.env };
const CLAIMED_ROW = {
  id: "invitation-1",
  zvoove_inbound_candidate_id: "candidate-1",
  applicant_id: "applicant-1",
  status: "claimed",
  claim_token: "claim-token-1",
  claimed_at: new Date().toISOString(),
  attempt_count: 0,
  last_attempted_at: null,
  last_error_code: null,
  sent_at: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};
const RECIPIENT_ROW = { email: "jasin@example.invalid", first_name: "Jasin" };
const ATTEMPT_ROW = { attempt_id: "attempt-1", recovery_token_id: "token-1" };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
  process.env.RESEND_API_KEY = "test-key";
  process.env.NEXT_PUBLIC_APP_URL = "https://bewerberbogen.power-people.eu";
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("checkZvooveInvitationEmailConfig", () => {
  test("configured when both env vars are present", () => {
    expect(checkZvooveInvitationEmailConfig()).toEqual({ configured: true });
  });

  test("reports every missing var, not just the first", () => {
    delete process.env.RECOVERY_EMAIL_FROM;
    delete process.env.RESEND_API_KEY;
    expect(checkZvooveInvitationEmailConfig()).toEqual({
      configured: false,
      missing: ["RECOVERY_EMAIL_FROM", "RESEND_API_KEY"],
    });
  });
});

describe("processZvooveInvitation", () => {
  test("not_claimable when claim finds no row (already claimed elsewhere, or terminal)", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "not_claimable" });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("not_claimable when the claim RPC itself errors", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "not_claimable" });
  });

  test("recipient lookup is scoped by invitation_id + claim_token, never a free-standing applicant_id", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null }) // recipient
      .mockResolvedValueOnce({ data: null, error: { code: "P0002" } }); // create_zvoove_invitation_attempt (stop here)

    await processZvooveInvitation("invitation-1");

    expect(rpcMock).toHaveBeenNthCalledWith(2, "zvoove_invitation_recipient", {
      p_invitation_id: CLAIMED_ROW.id,
      p_claim_token: CLAIMED_ROW.claim_token,
    });
  });

  test("blocked_data when the recipient lookup fails", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: null, error: { code: "P0002" } }) // recipient lookup fails
      .mockResolvedValueOnce({ data: [{ id: "invitation-1" }], error: null }); // finalize_blocked

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "blocked_data" });
    expect(rpcMock).toHaveBeenNthCalledWith(3, "finalize_zvoove_invitation_blocked", {
      p_invitation_id: "invitation-1",
      p_claim_token: "claim-token-1",
      p_error_code: "recipient_lookup_failed",
    });
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("blocked_data when the applicant's email is missing/invalid — no attempt or token is ever created", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [{ email: "not-an-email", first_name: "Jasin" }], error: null }) // recipient
      .mockResolvedValueOnce({ data: [{ id: "invitation-1" }], error: null }); // finalize_blocked

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "blocked_data" });
    expect(rpcMock).toHaveBeenNthCalledWith(3, "finalize_zvoove_invitation_blocked", {
      p_invitation_id: "invitation-1",
      p_claim_token: "claim-token-1",
      p_error_code: "invalid_applicant_email",
    });
    // Never reached create_zvoove_invitation_attempt or the send step.
    expect(rpcMock).not.toHaveBeenCalledWith("create_zvoove_invitation_attempt", expect.anything());
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("blocked_data when finalizeBlocked itself hits a lost claim (P0002) is reported as not_claimable, never thrown", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ email: "bad", first_name: null }], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "P0002" } });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "not_claimable" });
  });

  test("attempt_creation_failed when create_zvoove_invitation_attempt fails — no finalize call is made, nothing sent", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null }) // recipient
      .mockResolvedValueOnce({ data: null, error: { code: "P0002" } }); // create_zvoove_invitation_attempt: claim lost

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "attempt_creation_failed" });
    expect(rpcMock).toHaveBeenCalledTimes(3);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("stale_ownership_lost when the pre-send ownership check reports not owned — Resend is never called", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null }) // recipient
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null }) // create attempt
      .mockResolvedValueOnce({ data: [{ owned: false, eligible: true }], error: null }); // ownership check: lost — eligible is irrelevant here

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "stale_ownership_lost" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    // No finalize call either — the stale worker must never touch
    // lifecycle state that now belongs to whoever reclaimed it.
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_blocked", expect.anything());
  });

  test("stale_ownership_lost when owned=false regardless of the eligible value (owned is checked and short-circuited first)", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: false, eligible: false }], error: null });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "stale_ownership_lost" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
  });

  test("stale_ownership_lost when the ownership-check RPC itself errors — fails closed, never sends, logs the genuine RPC error", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "stale_ownership_lost" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
    expect(consoleErrorSpy).toHaveBeenCalledWith("verify_zvoove_invitation_attempt_ownership_failed", { code: "UNKNOWN" });
    consoleErrorSpy.mockRestore();
  });

  test("stale_ownership_lost with a diagnostic log when the RPC succeeds but returns zero rows", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [], error: null }); // zero rows — should be structurally unreachable, but handled

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "stale_ownership_lost" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
    expect(consoleErrorSpy).toHaveBeenCalledWith("verify_zvoove_invitation_attempt_ownership_unexpected_result", {
      reason: "zero_rows",
    });
    consoleErrorSpy.mockRestore();
  });

  test("stale_ownership_lost with a diagnostic log when owned is present but not a boolean — never treated as truthy", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: "true", eligible: true }], error: null }); // malformed: string, not boolean

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "stale_ownership_lost" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
    expect(consoleErrorSpy).toHaveBeenCalledWith("verify_zvoove_invitation_attempt_ownership_unexpected_result", {
      reason: "owned_not_boolean",
    });
    consoleErrorSpy.mockRestore();
  });

  test("applicant_no_longer_eligible when ownership is positively true but the applicant has since submitted — Resend is never called, attempt is finalized failed, claim is released", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null }) // claim
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null }) // recipient
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null }) // create attempt
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: false }], error: null }) // ownership check: owned, but no longer eligible
      .mockResolvedValueOnce({
        data: [{ attempt_id: "attempt-1", invitation_id: "invitation-1", status: "failed" }],
        error: null,
      }); // finalize

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "applicant_no_longer_eligible" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    // Unlike stale_ownership_lost, this worker genuinely owns the row and
    // must finalize it itself — no other worker will ever reclaim it,
    // since claim_zvoove_invitation now also requires the applicant to
    // be in_progress.
    expect(rpcMock).toHaveBeenNthCalledWith(5, "finalize_zvoove_invitation_attempt", {
      p_attempt_id: "attempt-1",
      p_claim_token: "claim-token-1",
      p_status: "failed",
      p_error_code: "applicant_no_longer_eligible",
    });
  });

  test("unexpected_verification_result (NOT applicant_no_longer_eligible) when owned=true but eligible is missing — never finalized as a false business conclusion, diagnostic logged", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true }], error: null }); // no eligible column at all

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "unexpected_verification_result" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    // The critical assertion: a malformed eligible value must never be
    // silently finalized as the legitimate applicant_no_longer_eligible
    // business condition — that would write a false conclusion to durable
    // state. Nothing is finalized at all.
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
    expect(consoleErrorSpy).toHaveBeenCalledWith("verify_zvoove_invitation_attempt_ownership_unexpected_result", {
      reason: "eligible_not_boolean",
    });
    consoleErrorSpy.mockRestore();
  });

  test("unexpected_verification_result when owned=true but eligible is a non-boolean malformed value", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: "false" }], error: null }); // string, not boolean

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "unexpected_verification_result" });
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalledWith("finalize_zvoove_invitation_attempt", expect.anything());
    expect(consoleErrorSpy).toHaveBeenCalledWith("verify_zvoove_invitation_attempt_ownership_unexpected_result", {
      reason: "eligible_not_boolean",
    });
    consoleErrorSpy.mockRestore();
  });

  test("owned + send success -> finalizes 'sent' with the attempt's own claim token, returns outcome sent", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: true }], error: null })
      .mockResolvedValueOnce({ data: [{ attempt_id: "attempt-1", invitation_id: "invitation-1", status: "sent" }], error: null });
    sendEmailMock.mockResolvedValueOnce({ success: true, messageId: "msg-1" });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "sent" });
    expect(rpcMock).toHaveBeenNthCalledWith(5, "finalize_zvoove_invitation_attempt", {
      p_attempt_id: "attempt-1",
      p_claim_token: "claim-token-1",
      p_status: "sent",
      p_error_code: null,
    });
  });

  test("owned + send failure -> finalizes 'failed' with the provider's own error code, returns outcome failed", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: true }], error: null })
      .mockResolvedValueOnce({ data: [{ attempt_id: "attempt-1", invitation_id: "invitation-1", status: "failed" }], error: null });
    sendEmailMock.mockResolvedValueOnce({ success: false, code: "internal_server_error" });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "failed", errorCode: "internal_server_error" });
    expect(rpcMock).toHaveBeenNthCalledWith(5, "finalize_zvoove_invitation_attempt", {
      p_attempt_id: "attempt-1",
      p_claim_token: "claim-token-1",
      p_status: "failed",
      p_error_code: "internal_server_error",
    });
  });

  test("owned + send threw (ambiguous) -> NOT finalized, not recorded sent or failed, outcome send_outcome_unknown", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: true }], error: null });
    sendEmailMock.mockResolvedValueOnce({ success: false, code: "SEND_THREW", ambiguous: true });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "send_outcome_unknown" });
    expect(rpcMock.mock.calls.filter((c) => c[0] === "finalize_zvoove_invitation_attempt")).toHaveLength(0);
  });

  test("the idempotency key passed to Resend is namespaced by this attempt's own id — never the applicant id", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: true }], error: null })
      .mockResolvedValueOnce({ data: [{ attempt_id: "attempt-1", invitation_id: "invitation-1", status: "sent" }], error: null });
    sendEmailMock.mockResolvedValueOnce({ success: true, messageId: "msg-1" });

    await processZvooveInvitation("invitation-1");

    expect(sendEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "zvoove-invitation:attempt-1" }),
    );
  });

  test("a finalize failure after a successful send still reports outcome sent — the email outcome is not undone by a bookkeeping failure", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [CLAIMED_ROW], error: null })
      .mockResolvedValueOnce({ data: [RECIPIENT_ROW], error: null })
      .mockResolvedValueOnce({ data: [ATTEMPT_ROW], error: null })
      .mockResolvedValueOnce({ data: [{ owned: true, eligible: true }], error: null })
      .mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } }); // finalize itself fails
    sendEmailMock.mockResolvedValueOnce({ success: true, messageId: "msg-1" });

    const result = await processZvooveInvitation("invitation-1");

    expect(result).toEqual({ outcome: "sent" });
  });
});

describe("runZvooveInvitationProcessingPass", () => {
  test("aborts before any claim/attempt when required email config is missing — zero reconcile, zero list, zero claims", async () => {
    delete process.env.RECOVERY_EMAIL_FROM;

    const summary = await runZvooveInvitationProcessingPass();

    expect(summary).toEqual({ configured: false, reconciledCount: 0, attempted: 0, outcomes: {} });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
  });

  test("reconciles, then lists claimable invitations honoring the limit", async () => {
    rpcMock.mockResolvedValueOnce({ data: [{ id: "new-invitation" }], error: null }); // reconcile
    rpcMock.mockResolvedValueOnce({ data: [], error: null }); // list claimable

    const summary = await runZvooveInvitationProcessingPass(5);

    expect(rpcMock).toHaveBeenNthCalledWith(1, "zvoove_invitation_reconcile");
    expect(rpcMock).toHaveBeenNthCalledWith(2, "zvoove_invitation_list_claimable", { p_limit: 5 });
    expect(fromMock).not.toHaveBeenCalled();
    expect(summary.reconciledCount).toBe(1);
    expect(summary.attempted).toBe(0);
  });

  test("processes the invitations in the order the database returned them", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null }); // reconcile
    rpcMock.mockResolvedValueOnce({ data: [{ id: "oldest" }, { id: "middle" }, { id: "newest" }], error: null }); // list claimable
    rpcMock.mockResolvedValue({ data: [], error: null }); // every claim finds nothing

    await runZvooveInvitationProcessingPass(20);

    const claimed = rpcMock.mock.calls.filter(([name]) => name === "claim_zvoove_invitation").map(([, args]) => args.p_id);
    expect(claimed).toEqual(["oldest", "middle", "newest"]);
  });

  test("one invitation throwing does not stop the batch — every outcome is tallied", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null }); // reconcile
    rpcMock.mockResolvedValueOnce({ data: [{ id: "a" }, { id: "b" }], error: null }); // list claimable

    // First invitation ("a"): claim throws.
    rpcMock.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    // Second invitation ("b"): claim finds nothing claimable.
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const summary = await runZvooveInvitationProcessingPass(20);

    expect(summary.attempted).toBe(2);
    expect(summary.outcomes.unexpected_error).toBe(1);
    expect(summary.outcomes.not_claimable).toBe(1);
  });

  test("a list failure returns a summary with zero attempted rather than throwing", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null }); // reconcile
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } }); // list claimable

    const summary = await runZvooveInvitationProcessingPass();

    expect(summary).toEqual({ configured: true, reconciledCount: 0, attempted: 0, outcomes: {} });
  });
});
