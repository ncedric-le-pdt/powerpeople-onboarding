import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { createZvooveInvitationAttempt, ZVOOVE_INVITATION_EXPIRES_IN_DAYS } from "@/lib/zvoove/invitation/token-service";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const ORIGINAL_APP_URL = process.env.NEXT_PUBLIC_APP_URL;

describe("createZvooveInvitationAttempt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = "https://bewerberbogen.power-people.eu";
  });

  afterEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = ORIGINAL_APP_URL;
  });

  test("expiry is fixed 3 days out (the business rule's own constant)", () => {
    expect(ZVOOVE_INVITATION_EXPIRES_IN_DAYS).toBe(3);
  });

  test("calls create_zvoove_invitation_attempt with a token hash and ~3-day expiry, and never sends the raw token to the RPC", async () => {
    rpcMock.mockResolvedValueOnce({
      data: [{ attempt_id: "attempt-1", recovery_token_id: "token-1" }],
      error: null,
    });

    const before = Date.now();
    const result = await createZvooveInvitationAttempt("invitation-1", "claim-token-1");
    const after = Date.now();

    expect(rpcMock).toHaveBeenCalledTimes(1);
    const [name, args] = rpcMock.mock.calls[0];
    expect(name).toBe("create_zvoove_invitation_attempt");
    expect(args.p_invitation_id).toBe("invitation-1");
    expect(args.p_claim_token).toBe("claim-token-1");
    // The hash is a 64-char lowercase hex SHA-256 digest, never the raw
    // base64url token itself.
    expect(args.p_token_hash).toMatch(/^[0-9a-f]{64}$/);

    const expiresAtMs = new Date(args.p_expires_at).getTime();
    const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + threeDaysMs - 5000);
    expect(expiresAtMs).toBeLessThanOrEqual(after + threeDaysMs + 5000);

    expect(result).toEqual({
      success: true,
      attemptId: "attempt-1",
      recoveryTokenId: "token-1",
      invitationUrl: expect.stringContaining("https://bewerberbogen.power-people.eu/onboarding/recover/"),
    });
  });

  test("each call mints a different raw token, so the resulting invitation URLs never collide", async () => {
    rpcMock
      .mockResolvedValueOnce({ data: [{ attempt_id: "a1", recovery_token_id: "t1" }], error: null })
      .mockResolvedValueOnce({ data: [{ attempt_id: "a2", recovery_token_id: "t2" }], error: null });

    const first = await createZvooveInvitationAttempt("invitation-1", "claim-1");
    const second = await createZvooveInvitationAttempt("invitation-1", "claim-2");

    expect(first.success && second.success).toBe(true);
    if (first.success && second.success) {
      expect(first.invitationUrl).not.toBe(second.invitationUrl);
    }
    // Different raw tokens hash differently too.
    expect(rpcMock.mock.calls[0][1].p_token_hash).not.toBe(rpcMock.mock.calls[1][1].p_token_hash);
  });

  test("an RPC error (e.g. the claim was lost, P0002) is reported as failure, never thrown", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });

    const result = await createZvooveInvitationAttempt("invitation-1", "stale-claim-token");

    expect(result).toEqual({ success: false });
  });

  test("an empty RPC result (defensive) is treated as failure", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const result = await createZvooveInvitationAttempt("invitation-1", "claim-1");

    expect(result).toEqual({ success: false });
  });

  test("a missing NEXT_PUBLIC_APP_URL fails safely after the RPC already succeeded, without throwing", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    rpcMock.mockResolvedValueOnce({
      data: [{ attempt_id: "attempt-1", recovery_token_id: "token-1" }],
      error: null,
    });

    const result = await createZvooveInvitationAttempt("invitation-1", "claim-1");

    expect(result).toEqual({ success: false });
  });
});
