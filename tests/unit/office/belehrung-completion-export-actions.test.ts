import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { verifyOffice, retryRow, exportJob, afterCallbacks } = vi.hoisted(() => ({
  verifyOffice: vi.fn(),
  retryRow: vi.fn(),
  exportJob: vi.fn(),
  afterCallbacks: [] as (() => Promise<void>)[],
}));
vi.mock("next/server", () => ({ after: (fn: () => Promise<void>) => afterCallbacks.push(fn) }));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verifyOffice }));
vi.mock("@/lib/zvoove/outbound/completion-export-rpc", () => ({ retryOfficeCompletionExportRow: retryRow }));
vi.mock("@/lib/zvoove/outbound/completion-export-service", () => ({ runCompletionExportJob: exportJob }));
vi.mock("@/lib/belehrungen/completion/service", () => ({ retryOfficeCompletionGeneration: vi.fn() }));
vi.mock("@/lib/office/belehrung-invitation-service", () => ({
  attemptBelehrungInvitation: vi.fn(),
  attemptBulkBelehrungInvitations: vi.fn(),
  correctBelehrungInvitationEmail: vi.fn(),
  getBelehrungInvitationTargets: vi.fn(),
  resolveBelehrungUnknownSend: vi.fn(),
}));
vi.mock("@/lib/belehrungen/config", () => ({ resolveBelehrungenSendMode: () => "preview" }));

import { retryBelehrungCompletionExportAction } from "@/app/office/(dashboard)/belehrungen/actions";

const ID = "3f2c1d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";

beforeEach(() => {
  [verifyOffice, retryRow, exportJob].forEach((m) => m.mockReset());
  afterCallbacks.length = 0;
  verifyOffice.mockResolvedValue({ valid: true, branch: "Mannheim" });
  exportJob.mockResolvedValue({});
});

describe("manual retry of the Belehrungsnachweis transfer", () => {
  test("needs a valid Office session and a UUID before anything reaches the database", async () => {
    verifyOffice.mockResolvedValue({ valid: false });
    expect((await retryBelehrungCompletionExportAction(ID)).success).toBe(false);
    verifyOffice.mockResolvedValue({ valid: true, branch: "Mannheim" });
    expect((await retryBelehrungCompletionExportAction("not-a-uuid")).success).toBe(false);
    expect(retryRow).not.toHaveBeenCalled();
  });

  test("re-queues through the branch-checked database function and then lets the worker verify everything again", async () => {
    retryRow.mockResolvedValue("requeued");
    expect(await retryBelehrungCompletionExportAction(ID)).toEqual({ success: true });
    expect(retryRow).toHaveBeenCalledWith(ID, "Mannheim");
    expect(exportJob).not.toHaveBeenCalled();
    await afterCallbacks[0]();
    // The retry itself uploads nothing: the shared worker re-runs identity verification and the duplicate check.
    expect(exportJob).toHaveBeenCalledTimes(1);
  });

  test("an ineligible status (exported, employee block, uncertain upload) is refused and nothing runs", async () => {
    retryRow.mockResolvedValue("not_retryable");
    const result = await retryBelehrungCompletionExportAction(ID);
    expect(result.success).toBe(false);
    expect(afterCallbacks).toHaveLength(0);
    expect(exportJob).not.toHaveBeenCalled();
  });

  test("a database error gives a generic message", async () => {
    retryRow.mockResolvedValue("error");
    const result = await retryBelehrungCompletionExportAction(ID);
    expect(result).toMatchObject({ success: false });
    expect(JSON.stringify(result)).not.toMatch(/PGRST|P000/);
  });
});
