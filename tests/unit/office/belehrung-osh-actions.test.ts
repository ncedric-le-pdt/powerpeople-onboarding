import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const verify = vi.fn();
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: () => verify() }));
const preview = vi.fn();
const execute = vi.fn();
vi.mock("@/lib/zvoove/outbound/osh-manual-service", () => ({
  previewManualOshExport: (...a: unknown[]) => preview(...a),
  executeManualOshExport: (...a: unknown[]) => execute(...a),
}));

import { executeOshExportAction, previewOshExportAction } from "@/app/office/(dashboard)/belehrungen/osh-actions";

const ID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  [verify, preview, execute].forEach((m) => m.mockReset());
  verify.mockResolvedValue({ valid: true, userId: "office-user", branch: "Mannheim" });
});

describe("authorization", () => {
  test("no valid Office session: nothing is called", async () => {
    verify.mockResolvedValue({ valid: false });
    expect((await previewOshExportAction([ID])).success).toBe(false);
    expect((await executeOshExportAction({ exportIds: [ID], confirmed: true })).success).toBe(false);
    expect(preview).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  test("branch and actor come only from the session, never from the request", async () => {
    execute.mockResolvedValue({ status: "done", batchId: "b", results: [] });
    await executeOshExportAction({ exportIds: [ID], confirmed: true, branch: "Hannover", actorUserId: "someone-else" } as never);
    expect(execute).toHaveBeenCalledWith({ branch: "Mannheim", actorUserId: "office-user", exportIds: [ID], confirmed: true });
  });
});

describe("invalid requests never reach the service", () => {
  test.each([[[]], [["not-a-uuid"]], [Array.from({ length: 11 }, () => ID)], [undefined]])("preview %j", async (ids) => {
    expect((await previewOshExportAction(ids as never)).success).toBe(false);
    expect(preview).not.toHaveBeenCalled();
  });

  test("execute requires the literal confirmed: true", async () => {
    for (const confirmed of [false, undefined, "true", 1]) {
      expect((await executeOshExportAction({ exportIds: [ID], confirmed } as never)).success).toBe(false);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("results", () => {
  test("a closed gate is reported plainly and nothing is claimed to have been sent", async () => {
    execute.mockResolvedValue({ status: "gate_closed" });
    const r = await executeOshExportAction({ exportIds: [ID], confirmed: true });
    expect(r).toMatchObject({ success: false });
    expect(r.success === false && r.error).toMatch(/nicht aktiviert/);
  });

  test("per-record outcomes are passed through; a thrown error becomes a generic message without details", async () => {
    execute.mockResolvedValueOnce({ status: "done", batchId: "b", results: [{ exportId: ID, training: "sicherheit", action: "export", outcome: "failed", audited: true }] });
    expect(await executeOshExportAction({ exportIds: [ID], confirmed: true })).toEqual({
      success: true,
      rows: [{ exportId: ID, outcome: "failed", action: "export", audited: true }],
    });
    execute.mockRejectedValueOnce(new Error("secret internals"));
    const r = await executeOshExportAction({ exportIds: [ID], confirmed: true });
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  test("preview passes the closed block reason through", async () => {
    preview.mockResolvedValue({ gateOpen: true, rows: [{ exportId: ID, training: "sicherheit", state: "blocked_identity", blockReason: "identity_mismatch", automaticAttemptsExhausted: false }] });
    expect(await previewOshExportAction([ID])).toMatchObject({ success: true, rows: [{ state: "blocked_identity", blockReason: "identity_mismatch" }] });
  });
});
