import { describe, expect, test, vi } from "vitest";
import { reconcileZvooveInvitations } from "@/lib/zvoove/invitation/reconciliation-service";

vi.mock("server-only", () => ({}));

const rpcMock = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

describe("reconcileZvooveInvitations", () => {
  test("calls zvoove_invitation_reconcile with no arguments and reports the created count", async () => {
    rpcMock.mockResolvedValueOnce({ data: [{ id: "a" }, { id: "b" }], error: null });

    const result = await reconcileZvooveInvitations();

    expect(rpcMock).toHaveBeenCalledWith("zvoove_invitation_reconcile");
    expect(result).toEqual({ success: true, createdCount: 2 });
  });

  test("zero newly-eligible candidates is success with createdCount 0, not a failure", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null });

    const result = await reconcileZvooveInvitations();

    expect(result).toEqual({ success: true, createdCount: 0 });
  });

  test("an RPC error is reported as failure, never thrown", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "UNKNOWN" } });

    const result = await reconcileZvooveInvitations();

    expect(result).toEqual({ success: false });
  });

  test("null data (defensive) is treated as zero created", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: null });

    const result = await reconcileZvooveInvitations();

    expect(result).toEqual({ success: true, createdCount: 0 });
  });
});
