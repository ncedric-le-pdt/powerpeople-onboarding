import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockVerifyOfficeSession, mockVerify, mockReject, mockRefresh } = vi.hoisted(() => ({
  mockVerifyOfficeSession: vi.fn(),
  mockVerify: vi.fn(),
  mockReject: vi.fn(),
  mockRefresh: vi.fn(),
}));

vi.mock("next/cache", () => ({ refresh: mockRefresh }));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: mockVerifyOfficeSession }));
vi.mock("@/lib/office/document-review-service", () => ({
  verifyOfficeDocument: mockVerify,
  rejectOfficeDocument: mockReject,
  getOfficeDocumentDownloadUrl: vi.fn(),
}));

import { rejectDocumentAction, verifyDocumentAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const DOCUMENT_ID = "22222222-2222-2222-2222-222222222222";
const SESSION = { valid: true, userId: "office-user", email: "o@example.invalid", fullName: "Office", branch: "Mannheim" };

beforeEach(() => {
  mockVerifyOfficeSession.mockReset();
  mockVerify.mockReset();
  mockReject.mockReset();
  mockRefresh.mockReset();
});

// The page refresh after a document review happens inside the Server
// Action (next/cache refresh()), so the updated page is returned with
// the action result instead of via a second client router.refresh().
describe("document review actions refresh the page server-side", () => {
  test("a successful verify refreshes exactly once and returns the service result", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockVerify.mockResolvedValue({ success: true });

    await expect(verifyDocumentAction(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({ success: true });
    expect(mockVerify).toHaveBeenCalledWith(APPLICANT_ID, DOCUMENT_ID, "office-user", "Mannheim");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  test("a successful reject refreshes exactly once", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockReject.mockResolvedValue({ success: true });

    await expect(rejectDocumentAction(APPLICANT_ID, DOCUMENT_ID, "unleserlich")).resolves.toEqual({ success: true });
    expect(mockReject).toHaveBeenCalledWith(APPLICANT_ID, DOCUMENT_ID, "office-user", "unleserlich", "Mannheim");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  test("a failed verify or reject does not refresh", async () => {
    mockVerifyOfficeSession.mockResolvedValue(SESSION);
    mockVerify.mockResolvedValue({ success: false, error: "Fehler." });
    mockReject.mockResolvedValue({ success: false, error: "Fehler." });

    await expect(verifyDocumentAction(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({ success: false, error: "Fehler." });
    await expect(rejectDocumentAction(APPLICANT_ID, DOCUMENT_ID, "x")).resolves.toEqual({ success: false, error: "Fehler." });
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  test("an invalid session neither mutates nor refreshes", async () => {
    mockVerifyOfficeSession.mockResolvedValue({ valid: false });

    const verify = await verifyDocumentAction(APPLICANT_ID, DOCUMENT_ID);
    const reject = await rejectDocumentAction(APPLICANT_ID, DOCUMENT_ID, "x");

    expect(verify.success).toBe(false);
    expect(reject.success).toBe(false);
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockReject).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});
