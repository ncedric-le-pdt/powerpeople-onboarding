import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { verifyMock, archiveMock, restoreMock, resolveMock } = vi.hoisted(() => ({
  verifyMock: vi.fn(),
  archiveMock: vi.fn(),
  restoreMock: vi.fn(),
  resolveMock: vi.fn(),
}));
vi.mock("@/lib/lohn/session", () => ({ verifyLohnSession: verifyMock }));
vi.mock("@/lib/lohn/archive-service", () => ({
  archiveLohnApplicant: archiveMock,
  restoreLohnApplicant: restoreMock,
  resolveLohnRetentionReview: resolveMock,
}));

import {
  archiveApplicantAction,
  resolveRetentionReviewAction,
  restoreApplicantAction,
} from "@/app/lohn/(dashboard)/archive/actions";

const ID = "11111111-1111-1111-1111-111111111111";
const LOHN = { valid: true, userId: "lohn-user-1", email: "l@x.invalid", fullName: "Lohn", branch: "Hannover" };

beforeEach(() => {
  verifyMock.mockReset();
  archiveMock.mockReset();
  restoreMock.mockReset();
  resolveMock.mockReset();
  verifyMock.mockResolvedValue(LOHN);
});

describe.each([
  ["restoreApplicantAction", (id: string) => restoreApplicantAction(id), restoreMock],
  ["archiveApplicantAction", (id: string) => archiveApplicantAction(id, "Grund"), archiveMock],
  ["resolveRetentionReviewAction", (id: string) => resolveRetentionReviewAction(id, "Notiz"), resolveMock],
])("%s authorization", (_name, call, service) => {
  test("an invalid session (also an Office user, who has no lohn_users row) is refused before anything happens", async () => {
    verifyMock.mockResolvedValue({ valid: false });
    const result = await call(ID);
    expect(result.success).toBe(false);
    expect(service).not.toHaveBeenCalled();
  });

  test("a malformed id never reaches the service", async () => {
    const result = await call("not-a-uuid");
    expect(result.success).toBe(false);
    expect(service).not.toHaveBeenCalled();
  });
});

describe("restoreApplicantAction", () => {
  test("passes the verified user id (never a client value) and reports success", async () => {
    restoreMock.mockResolvedValue("restored");
    const result = await restoreApplicantAction(ID);
    expect(restoreMock).toHaveBeenCalledWith("lohn-user-1", ID);
    expect(result).toEqual({ success: true, message: expect.stringContaining("Wiederhergestellt") });
  });

  test("another branch / unknown applicant is a generic refusal", async () => {
    restoreMock.mockResolvedValue("not_found");
    expect(await restoreApplicantAction(ID)).toEqual({ success: false, error: expect.stringContaining("nicht verfügbar") });
  });

  test("not archived is a harmless success; an infrastructure failure is a retryable error", async () => {
    restoreMock.mockResolvedValueOnce("not_archived");
    expect((await restoreApplicantAction(ID)).success).toBe(true);
    restoreMock.mockRejectedValueOnce(new Error("rpc down"));
    expect(await restoreApplicantAction(ID)).toEqual({ success: false, error: expect.stringContaining("fehlgeschlagen") });
  });
});

describe("archiveApplicantAction", () => {
  test("requires a reason and enforces the length limit before the database", async () => {
    expect((await archiveApplicantAction(ID, "   ")).success).toBe(false);
    expect((await archiveApplicantAction(ID, "x".repeat(501))).success).toBe(false);
    expect(archiveMock).not.toHaveBeenCalled();
  });

  test("archives with the trimmed reason for the verified Lohn user", async () => {
    archiveMock.mockResolvedValue("archived");
    const result = await archiveApplicantAction(ID, "  nicht angetreten  ");
    expect(archiveMock).toHaveBeenCalledWith("lohn-user-1", ID, "nicht angetreten");
    expect(result.success).toBe(true);
  });

  test("maps every outcome", async () => {
    archiveMock.mockResolvedValueOnce("already_archived");
    expect((await archiveApplicantAction(ID, "g")).success).toBe(true);
    archiveMock.mockResolvedValueOnce("export_in_flight");
    expect(await archiveApplicantAction(ID, "g")).toEqual({ success: false, error: expect.stringContaining("Export") });
    archiveMock.mockResolvedValueOnce("not_found");
    expect((await archiveApplicantAction(ID, "g")).success).toBe(false);
  });
});

describe("resolveRetentionReviewAction", () => {
  test("requires a note within the limit", async () => {
    expect((await resolveRetentionReviewAction(ID, " ")).success).toBe(false);
    expect((await resolveRetentionReviewAction(ID, "x".repeat(501))).success).toBe(false);
    expect(resolveMock).not.toHaveBeenCalled();
  });

  test("resolves for the verified Lohn user and maps outcomes", async () => {
    resolveMock.mockResolvedValueOnce("resolved");
    expect((await resolveRetentionReviewAction(ID, "geprüft")).success).toBe(true);
    expect(resolveMock).toHaveBeenCalledWith("lohn-user-1", ID, "geprüft");
    resolveMock.mockResolvedValueOnce("already_resolved");
    expect((await resolveRetentionReviewAction(ID, "geprüft")).success).toBe(true);
    resolveMock.mockResolvedValueOnce("not_outstanding");
    expect((await resolveRetentionReviewAction(ID, "geprüft")).success).toBe(false);
    resolveMock.mockResolvedValueOnce("not_found");
    expect((await resolveRetentionReviewAction(ID, "geprüft")).success).toBe(false);
  });
});
