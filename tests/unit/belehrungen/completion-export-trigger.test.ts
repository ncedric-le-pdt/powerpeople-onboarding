import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { hashMock, submitMock, recovery, exportJob, oshRun, afterCallbacks } = vi.hoisted(() => ({
  hashMock: vi.fn(),
  submitMock: vi.fn(),
  recovery: vi.fn(),
  exportJob: vi.fn(),
  oshRun: vi.fn(),
  afterCallbacks: [] as (() => Promise<void>)[],
}));
vi.mock("next/server", () => ({ after: (fn: () => Promise<void>) => afterCallbacks.push(fn) }));
vi.mock("@/lib/belehrungen/portal-session", () => ({ readPortalSessionHash: hashMock }));
vi.mock("@/lib/belehrungen/portal-service", () => ({
  gradePortalStage: vi.fn(), recordPortalVideoEvent: vi.fn(), submitPortal: submitMock, createPortalVideoUrls: vi.fn(), getPortalStageQuestions: vi.fn(),
}));
vi.mock("@/lib/belehrungen/completion/service", () => ({ runCompletionRecovery: recovery }));
vi.mock("@/lib/zvoove/outbound/completion-export-service", () => ({ runCompletionExportJob: exportJob }));
vi.mock("@/lib/zvoove/outbound/osh-export-service", () => ({ runBelehrungOshExport: oshRun }));

import { submitBelehrungenAction } from "@/app/belehrungen/actions";

beforeEach(() => {
  [hashMock, submitMock, recovery, exportJob, oshRun].forEach((m) => m.mockReset());
  afterCallbacks.length = 0;
  hashMock.mockResolvedValue("a".repeat(64));
  recovery.mockResolvedValue({ due: 1, finalized: 1, failed: 0, skipped: 0 });
  exportJob.mockResolvedValue({});
  oshRun.mockResolvedValue({ enabled: true });
});

describe("the event that starts the Belehrungsnachweis export", () => {
  test("a new submission schedules PDF generation and then, in the same background task, the zvoove export", async () => {
    submitMock.mockResolvedValue({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    const result = await submitBelehrungenAction(true);
    expect(result.ok).toBe(true);
    // Nothing runs inside the applicant's response.
    expect(recovery).not.toHaveBeenCalled();
    expect(exportJob).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);
    await afterCallbacks[0]();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(exportJob).toHaveBeenCalledTimes(1);
    expect(recovery.mock.invocationCallOrder[0]).toBeLessThan(exportJob.mock.invocationCallOrder[0]);
  });

  test("the OSH dates are exported in the same background task, in a small bounded run", async () => {
    submitMock.mockResolvedValue({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    await submitBelehrungenAction(true);
    expect(oshRun).not.toHaveBeenCalled();
    await afterCallbacks[0]();
    expect(oshRun).toHaveBeenCalledWith({ attemptLimit: 5, examineLimit: 10, budgetMs: 30_000 });
    expect(exportJob.mock.invocationCallOrder[0]).toBeLessThan(oshRun.mock.invocationCallOrder[0]);
  });

  test("a failing OSH run or a failing PDF export cannot stop the other or the applicant's result", async () => {
    submitMock.mockResolvedValue({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    oshRun.mockRejectedValue(new Error("zvoove down"));
    const result = await submitBelehrungenAction(true);
    expect(result.ok).toBe(true);
    await expect(afterCallbacks[0]()).resolves.toBeUndefined();
    expect(exportJob).toHaveBeenCalledTimes(1);
  });

  test("a repeated confirmation (already submitted) starts nothing", async () => {
    submitMock.mockResolvedValue({ ok: true, data: { submittedAt: "t", alreadySubmitted: true } });
    await submitBelehrungenAction(true);
    expect(afterCallbacks).toHaveLength(0);
    expect(oshRun).not.toHaveBeenCalled();
  });

  test("a rejected submission starts nothing", async () => {
    submitMock.mockResolvedValue({ ok: false, reason: "not_ready" });
    await submitBelehrungenAction(true);
    expect(afterCallbacks).toHaveLength(0);
  });

  test("zvoove being unavailable (export job rejects) cannot affect the applicant's result or the background task", async () => {
    submitMock.mockResolvedValue({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    exportJob.mockRejectedValue(new Error("zvoove down"));
    const result = await submitBelehrungenAction(true);
    expect(result).toEqual({ ok: true, data: { submittedAt: "t", alreadySubmitted: false } });
    await expect(afterCallbacks[0]()).resolves.toBeUndefined();
  });
});
