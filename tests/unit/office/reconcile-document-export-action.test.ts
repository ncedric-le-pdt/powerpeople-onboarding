import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifySession, mockRequest, mockAttest } = vi.hoisted(() => ({
  mockVerifySession: vi.fn(),
  mockRequest: vi.fn(),
  mockAttest: vi.fn(),
}));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: mockVerifySession }));
vi.mock("@/lib/office/zvoove-export-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/office/zvoove-export-service")>()),
  requestZvooveDocumentReconciliation: mockRequest,
  requestZvooveDocumentAbsenceAttestation: mockAttest,
}));

import { attestDocumentMissingInZvooveAction, reconcileDocumentExportAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const A = "11111111-1111-1111-1111-111111111111";
const D = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  mockVerifySession.mockReset();
  mockRequest.mockReset();
  mockAttest.mockReset();
});

describe("reconcileDocumentExportAction — Office authorization", () => {
  test("no valid Office session -> not_authorized and nothing is attempted", async () => {
    mockVerifySession.mockResolvedValue({ valid: false });

    expect(await reconcileDocumentExportAction(A, D, "Grund der Prüfung")).toEqual({ success: false, code: "not_authorized" });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  test("identity and branch come only from the verified session, never from the arguments", async () => {
    mockVerifySession.mockResolvedValue({ valid: true, userId: "session-user", email: "x@example.invalid", fullName: "N", branch: "Berlin" });
    mockRequest.mockResolvedValue({ success: false, code: "unclear" });

    await reconcileDocumentExportAction(A, D, "Grund der Prüfung");

    expect(mockRequest).toHaveBeenCalledWith(A, D, "Grund der Prüfung", "session-user", "Berlin");
  });
});

describe("attestDocumentMissingInZvooveAction — Office authorization", () => {
  test("no valid Office session -> not_authorized and nothing is attested", async () => {
    mockVerifySession.mockResolvedValue({ valid: false });

    expect(await attestDocumentMissingInZvooveAction(A, D, "Grund der Prüfung", true)).toEqual({ success: false, code: "not_authorized" });
    expect(mockAttest).not.toHaveBeenCalled();
  });

  test("identity and branch come only from the session; the confirmation flag is passed through", async () => {
    mockVerifySession.mockResolvedValue({ valid: true, userId: "session-user", email: "x@example.invalid", fullName: "N", branch: "Berlin" });
    mockAttest.mockResolvedValue({ success: false, code: "too_recent" });

    await attestDocumentMissingInZvooveAction(A, D, "Grund der Prüfung", true);

    expect(mockAttest).toHaveBeenCalledWith(A, D, "Grund der Prüfung", true, "session-user", "Berlin");
  });
});
