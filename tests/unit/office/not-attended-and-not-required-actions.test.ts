import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { verifySession, suppress, markDoc, completeDoc } = vi.hoisted(() => ({
  completeDoc: vi.fn(),
  verifySession: vi.fn(),
  suppress: vi.fn(),
  markDoc: vi.fn(),
}));

vi.mock("@/lib/office/session", () => ({ verifyOfficeSession: verifySession }));
vi.mock("@/lib/office/invitations-service", () => ({ suppressApplicantOnboarding: suppress }));
vi.mock("@/lib/office/applicants-list-service", () => ({ listOfficeApplicants: vi.fn() }));
vi.mock("@/lib/office/document-completion-service", () => ({ completeDocumentRequirement: completeDoc }));
vi.mock("@/lib/office/document-not-required-service", () => ({ markDocumentNotRequired: markDoc }));

import { markNotAttendedAction } from "@/app/office/(dashboard)/applicants/actions";

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const REQUIREMENT_ID = "22222222-2222-2222-2222-222222222222";
const SESSION = { valid: true, userId: "office-user-1", branch: "Mannheim", role: "office" };
const ADMIN_SESSION = { valid: true, userId: "admin-1", branch: "Mannheim", role: "admin" };

beforeEach(() => {
  verifySession.mockReset();
  suppress.mockReset();
  markDoc.mockReset();
  completeDoc.mockReset();
});

describe("markNotAttendedAction", () => {
  test("requires a valid Office session", async () => {
    verifySession.mockResolvedValue({ valid: false });
    expect((await markNotAttendedAction(APPLICANT_ID)).success).toBe(false);
    expect(suppress).not.toHaveBeenCalled();
  });

  test("rejects a malformed id before touching the database", async () => {
    verifySession.mockResolvedValue(SESSION);
    expect((await markNotAttendedAction("nope")).success).toBe(false);
    expect(suppress).not.toHaveBeenCalled();
  });

  test("persists via the shared suppression service with user and branch from the session", async () => {
    verifySession.mockResolvedValue({ ...SESSION, branch: "Stuttgart" });
    suppress.mockResolvedValue({ outcome: "suppressed", reminderInFlight: false });
    const result = await markNotAttendedAction(APPLICANT_ID);
    expect(suppress).toHaveBeenCalledWith(APPLICANT_ID, "office-user-1", "Stuttgart");
    expect(result.success).toBe(true);
  });

  test("an already submitted/exported applicant is refused", async () => {
    verifySession.mockResolvedValue(SESSION);
    suppress.mockResolvedValue({ outcome: "not_suppressible", reminderInFlight: false });
    expect((await markNotAttendedAction(APPLICANT_ID)).success).toBe(false);
  });

  test("an unknown applicant (other branch) is refused", async () => {
    verifySession.mockResolvedValue(SESSION);
    suppress.mockResolvedValue({ outcome: "not_found", reminderInFlight: false });
    expect((await markNotAttendedAction(APPLICANT_ID)).success).toBe(false);
  });

  test("a service failure becomes a generic error", async () => {
    verifySession.mockResolvedValue(SESSION);
    suppress.mockRejectedValue(new Error("boom"));
    expect((await markNotAttendedAction(APPLICANT_ID)).success).toBe(false);
  });
});

describe("markDocumentNotRequiredAction", () => {
  test("requires a valid Office session", async () => {
    verifySession.mockResolvedValue({ valid: false });
    const { markDocumentNotRequiredAction } = await import("@/app/office/(dashboard)/applicants/[applicantId]/actions");
    expect((await markDocumentNotRequiredAction(APPLICANT_ID, REQUIREMENT_ID)).success).toBe(false);
    expect(markDoc).not.toHaveBeenCalled();
  });

  test("malformed ids never reach the service", async () => {
    verifySession.mockResolvedValue(SESSION);
    const { markDocumentNotRequiredAction } = await import("@/app/office/(dashboard)/applicants/[applicantId]/actions");
    expect((await markDocumentNotRequiredAction(APPLICANT_ID, "x")).success).toBe(false);
    expect(markDoc).not.toHaveBeenCalled();
  });

  test("user and branch come only from the session", async () => {
    verifySession.mockResolvedValue(ADMIN_SESSION);
    markDoc.mockResolvedValue({ success: true });
    const { markDocumentNotRequiredAction } = await import("@/app/office/(dashboard)/applicants/[applicantId]/actions");
    expect(await markDocumentNotRequiredAction(APPLICANT_ID, REQUIREMENT_ID)).toEqual({ success: true });
    expect(markDoc).toHaveBeenCalledWith(APPLICANT_ID, REQUIREMENT_ID, "admin-1", "Mannheim");
  });
});

describe("completeDocumentRequirementAction (Erledigt)", () => {
  test("requires a valid Office session", async () => {
    const { completeDocumentRequirementAction } = await import("@/app/office/(dashboard)/applicants/[applicantId]/actions");
    verifySession.mockResolvedValue({ valid: false });
    expect((await completeDocumentRequirementAction(APPLICANT_ID, REQUIREMENT_ID)).success).toBe(false);
    expect(completeDoc).not.toHaveBeenCalled();
  });

  test("rejects malformed ids before touching the database", async () => {
    const { completeDocumentRequirementAction } = await import("@/app/office/(dashboard)/applicants/[applicantId]/actions");
    verifySession.mockResolvedValue(SESSION);
    expect((await completeDocumentRequirementAction("nope", REQUIREMENT_ID)).success).toBe(false);
    expect((await completeDocumentRequirementAction(APPLICANT_ID, "nope")).success).toBe(false);
    expect(completeDoc).not.toHaveBeenCalled();
  });

  test("passes the user and branch of the verified session, never client values", async () => {
    const { completeDocumentRequirementAction } = await import("@/app/office/(dashboard)/applicants/[applicantId]/actions");
    verifySession.mockResolvedValue({ ...ADMIN_SESSION, branch: "Stuttgart" });
    completeDoc.mockResolvedValue({ success: true });
    const result = await completeDocumentRequirementAction(APPLICANT_ID, REQUIREMENT_ID);
    expect(completeDoc).toHaveBeenCalledWith(APPLICANT_ID, REQUIREMENT_ID, "admin-1", "Stuttgart");
    expect(result.success).toBe(true);
  });
});

describe("the two document actions are Administrator only", () => {
  const refused = [
    ["an ordinary Office user", SESSION],
    ["a session without a role", { valid: true, userId: "x", branch: "Mannheim" }],
    ["an Administrator without a selected branch", { valid: false, reason: "branch_required" }],
  ] as const;

  test.each(refused)("%s calling the actions directly reaches no service", async (_label, session) => {
    verifySession.mockResolvedValue(session);
    const { markDocumentNotRequiredAction, completeDocumentRequirementAction } = await import(
      "@/app/office/(dashboard)/applicants/[applicantId]/actions"
    );

    expect((await markDocumentNotRequiredAction(APPLICANT_ID, REQUIREMENT_ID)).success).toBe(false);
    expect((await completeDocumentRequirementAction(APPLICANT_ID, REQUIREMENT_ID)).success).toBe(false);
    expect(markDoc).not.toHaveBeenCalled();
    expect(completeDoc).not.toHaveBeenCalled();
  });

  test("an Office user keeps Onboarding nicht erforderlich", async () => {
    verifySession.mockResolvedValue(SESSION);
    suppress.mockResolvedValue({ outcome: "suppressed", reminderInFlight: false });
    expect((await markNotAttendedAction(APPLICANT_ID)).success).toBe(true);
  });
});
