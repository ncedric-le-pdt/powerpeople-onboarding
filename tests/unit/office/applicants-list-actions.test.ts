import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyOfficeSession, mockRequestZvooveBatchExport } = vi.hoisted(() => ({
  mockVerifyOfficeSession: vi.fn(),
  mockRequestZvooveBatchExport: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({
  verifyOfficeSession: mockVerifyOfficeSession,
}));
vi.mock("@/lib/office/zvoove-export-service", () => ({
  MAX_ZVOOVE_BATCH_SIZE: 25,
  requestZvooveBatchExport: mockRequestZvooveBatchExport,
}));

import { exportApplicantsToZvooveAction } from "@/app/office/(dashboard)/applicants/actions";

const APPLICANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const APPLICANT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const BRANCH = "Mannheim" as const;

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockRequestZvooveBatchExport.mockReset();
});

describe("exportApplicantsToZvooveAction — security boundary", () => {
  test("an invalid session is rejected without exporting anyone", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await exportApplicantsToZvooveAction([APPLICANT_A]);

    expect(result).toEqual({ status: "rejected", code: "not_authorized" });
    expect(mockRequestZvooveBatchExport).not.toHaveBeenCalled();
  });

  test("a thrown session check propagates rather than being reported as not authorized", async () => {
    mockVerifyOfficeSession.mockRejectedValue(new Error("Office session check failed"));

    await expect(exportApplicantsToZvooveAction([APPLICANT_A])).rejects.toThrow("Office session check failed");
    expect(mockRequestZvooveBatchExport).not.toHaveBeenCalled();
  });

  test("branch and Office user come only from the verified session, never from the payload", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: true, userId: OFFICE_USER_ID, branch: BRANCH });
    mockRequestZvooveBatchExport.mockResolvedValue({ status: "completed", items: [] });

    await exportApplicantsToZvooveAction([APPLICANT_A, APPLICANT_B]);

    expect(mockRequestZvooveBatchExport).toHaveBeenCalledWith([APPLICANT_A, APPLICANT_B], OFFICE_USER_ID, BRANCH);
    expect(exportApplicantsToZvooveAction.length).toBe(1);
  });

  test.each([
    ["not an array", { applicantIds: [APPLICANT_A] }],
    ["an empty array", []],
    ["a non-string id", [APPLICANT_A, 42]],
    ["more ids than one page can select", Array.from({ length: 26 }, () => APPLICANT_A)],
  ])("a malformed payload (%s) is rejected without exporting anyone", async (_label, payload) => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: true, userId: OFFICE_USER_ID, branch: BRANCH });

    const result = await exportApplicantsToZvooveAction(payload);

    expect(result).toEqual({ status: "rejected", code: "invalid_request" });
    expect(mockRequestZvooveBatchExport).not.toHaveBeenCalled();
  });

  test("the per-applicant batch result is returned unchanged", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: true, userId: OFFICE_USER_ID, branch: BRANCH });
    const batchResult = {
      status: "completed",
      items: [
        { applicantId: APPLICANT_A, result: { success: true, code: "exported", nextAction: "none" } },
        { applicantId: APPLICANT_B, result: { success: false, code: "export_unavailable", nextAction: "manual_review" } },
      ],
    };
    mockRequestZvooveBatchExport.mockResolvedValue(batchResult);

    expect(await exportApplicantsToZvooveAction([APPLICANT_A, APPLICANT_B])).toEqual(batchResult);
  });
});
