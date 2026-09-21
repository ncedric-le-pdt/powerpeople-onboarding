import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyOfficeSession, mockRequestZvooveExport } = vi.hoisted(() => ({
  mockVerifyOfficeSession: vi.fn(),
  mockRequestZvooveExport: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({
  verifyOfficeSession: mockVerifyOfficeSession,
}));
vi.mock("@/lib/office/zvoove-export-service", () => ({
  requestZvooveExport: mockRequestZvooveExport,
}));

// Every other service actions.ts imports is left unmocked deliberately —
// none of them are called by exportApplicantToZvooveAction, and none of
// them perform any Supabase/env-dependent work at module load time
// (createAdminClient() only throws when actually invoked), so importing
// the real module here is safe and avoids an unrelated, unnecessary
// mocking surface just to load this one file.
import { exportApplicantToZvooveAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const BRANCH = "Mannheim" as const;

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockRequestZvooveExport.mockReset();
});

describe("exportApplicantToZvooveAction — security boundary", () => {
  test("an invalid session (unauthenticated or not an Office user) is rejected without calling requestZvooveExport", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await exportApplicantToZvooveAction(APPLICANT_ID);

    expect(result).toEqual({ success: false, code: "not_authorized", nextAction: "none" });
    expect(mockRequestZvooveExport).not.toHaveBeenCalled();
  });

  test("a session-verification infrastructure failure propagates — never translated into a business result", async () => {
    mockVerifyOfficeSession.mockRejectedValue(new Error("Office session check failed"));

    await expect(exportApplicantToZvooveAction(APPLICANT_ID)).rejects.toThrow("Office session check failed");
    expect(mockRequestZvooveExport).not.toHaveBeenCalled();
  });

  test("a valid session passes officeUserId/officeBranch from the session only — never anything else", async () => {
    mockVerifyOfficeSession.mockResolvedValue({
      valid: true,
      userId: OFFICE_USER_ID,
      email: "office@example.invalid",
      fullName: "Office Person",
      branch: BRANCH,
    });
    mockRequestZvooveExport.mockResolvedValue({ success: true, code: "exported", nextAction: "none" });

    await exportApplicantToZvooveAction(APPLICANT_ID);

    expect(mockRequestZvooveExport).toHaveBeenCalledTimes(1);
    expect(mockRequestZvooveExport).toHaveBeenCalledWith(APPLICANT_ID, OFFICE_USER_ID, BRANCH);
  });

  test("the action itself accepts only one argument (applicantId) — enforced by its own type signature", () => {
    expect(exportApplicantToZvooveAction.length).toBe(1);
  });

  test("the result from requestZvooveExport is returned unchanged", async () => {
    mockVerifyOfficeSession.mockResolvedValue({
      valid: true,
      userId: OFFICE_USER_ID,
      email: "office@example.invalid",
      fullName: "Office Person",
      branch: BRANCH,
    });
    const serviceResult = { success: false, code: "not_export_ready", nextAction: "correct_data" } as const;
    mockRequestZvooveExport.mockResolvedValue(serviceResult);

    const result = await exportApplicantToZvooveAction(APPLICANT_ID);

    expect(result).toEqual(serviceResult);
  });
});
