import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { verifyMock, archiveMock } = vi.hoisted(() => ({ verifyMock: vi.fn(), archiveMock: vi.fn() }));
vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verifyMock }));
vi.mock("@/lib/office/archive-service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/office/archive-service")>("@/lib/office/archive-service");
  return { ...actual, archiveApplicantAsOffice: archiveMock };
});

import { archiveApplicantAsOfficeAction } from "@/app/office/(dashboard)/applicants/[applicantId]/archive-action";

const ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  verifyMock.mockReset();
  archiveMock.mockReset();
  verifyMock.mockResolvedValue({ valid: true, userId: "office-1", branch: "Mannheim", email: "o@x.invalid", fullName: "O" });
});

describe("archiveApplicantAsOfficeAction", () => {
  test("needs a valid Office session, a UUID and a reason before the database is asked", async () => {
    verifyMock.mockResolvedValueOnce({ valid: false });
    expect((await archiveApplicantAsOfficeAction(ID, "Grund")).success).toBe(false);
    expect((await archiveApplicantAsOfficeAction("nope", "Grund")).success).toBe(false);
    expect((await archiveApplicantAsOfficeAction(ID, "   ")).success).toBe(false);
    expect((await archiveApplicantAsOfficeAction(ID, "x".repeat(501))).success).toBe(false);
    expect(archiveMock).not.toHaveBeenCalled();
  });

  test("user and branch come only from the verified session; the reason is trimmed", async () => {
    archiveMock.mockResolvedValue("archived");
    const result = await archiveApplicantAsOfficeAction(ID, "  nicht erschienen ");
    expect(archiveMock).toHaveBeenCalledWith(ID, "office-1", "Mannheim", "nicht erschienen");
    expect(result.success).toBe(true);
  });

  test("an applicant exported to Lohn is refused with a pointer to Lohn", async () => {
    archiveMock.mockResolvedValue("exported_to_lohn");
    const result = await archiveApplicantAsOfficeAction(ID, "Grund");
    expect(result).toEqual({ success: false, error: expect.stringContaining("Lohn") });
  });

  test("maps the remaining outcomes and failures", async () => {
    archiveMock.mockResolvedValueOnce("already_archived");
    expect((await archiveApplicantAsOfficeAction(ID, "g")).success).toBe(true);
    archiveMock.mockResolvedValueOnce("export_in_flight");
    expect(await archiveApplicantAsOfficeAction(ID, "g")).toEqual({ success: false, error: expect.stringContaining("Export") });
    archiveMock.mockResolvedValueOnce("not_found");
    expect((await archiveApplicantAsOfficeAction(ID, "g")).success).toBe(false);
    archiveMock.mockRejectedValueOnce(new Error("down"));
    expect(await archiveApplicantAsOfficeAction(ID, "g")).toEqual({ success: false, error: expect.stringContaining("fehlgeschlagen") });
  });
});
