import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyOfficeSession, mockGetAttemptDetails } = vi.hoisted(() => ({
  mockVerifyOfficeSession: vi.fn(),
  mockGetAttemptDetails: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({
  verifyOfficeSession: mockVerifyOfficeSession,
}));
vi.mock("@/lib/office/zvoove-export-history-service", () => ({
  getOfficeZvooveExportAttemptDetails: mockGetAttemptDetails,
}));

import { getZvooveExportAttemptDetailsAction } from "@/app/office/(dashboard)/export-history/actions";

const ATTEMPT_ID = "aaaaaaaa-1111-1111-1111-111111111111";
const GENERIC_ERROR = "Die Details dieser zvoove-Übertragung konnten nicht geladen werden.";

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockGetAttemptDetails.mockReset();
});

describe("getZvooveExportAttemptDetailsAction", () => {
  test("an invalid session is rejected without reading anything", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const result = await getZvooveExportAttemptDetailsAction(ATTEMPT_ID);

    expect(result).toEqual({ success: false, error: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an." });
    expect(mockGetAttemptDetails).not.toHaveBeenCalled();
  });

  test.each(["not-a-uuid", "", "aaaaaaaa-1111-1111-1111-11111111111z"])(
    "a malformed attempt id (%s) returns the generic error without reading anything",
    async (attemptId) => {
      mockVerifyOfficeSession.mockResolvedValue({ valid: true, userId: "u", branch: "Mannheim" });

      const result = await getZvooveExportAttemptDetailsAction(attemptId);

      expect(result).toEqual({ success: false, error: GENERIC_ERROR });
      expect(mockGetAttemptDetails).not.toHaveBeenCalled();
    },
  );

  test("reads with the session's own branch, never a caller-supplied one", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: true, userId: "u", branch: "Hannover" });
    const attempt = { attemptId: ATTEMPT_ID };
    mockGetAttemptDetails.mockResolvedValue(attempt);

    const result = await getZvooveExportAttemptDetailsAction(ATTEMPT_ID);

    expect(mockGetAttemptDetails).toHaveBeenCalledWith(ATTEMPT_ID, "Hannover");
    expect(result).toEqual({ success: true, attempt });
  });

  test("a not-found / other-branch / infrastructure failure all return the same generic error", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: true, userId: "u", branch: "Mannheim" });
    mockGetAttemptDetails.mockRejectedValue(new Error("Failed to load office Zvoove export history"));

    const result = await getZvooveExportAttemptDetailsAction(ATTEMPT_ID);

    expect(result).toEqual({ success: false, error: GENERIC_ERROR });
  });
});
