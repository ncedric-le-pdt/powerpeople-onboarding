import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeApplicantWorkflow,
  getOfficeApplicantWorkflowHistory,
  transitionOfficeApplicantWorkflow,
} from "@/lib/office/applicant-workflow-service";

// Pure unit tests — no real network/database. Same mocking convention as
// tests/unit/office/document-review-service.test.ts.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const INVALID_ID = "not-a-uuid";

describe("getOfficeApplicantWorkflow", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps a found row to the camelCase DTO", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          status: "missing_info_requested",
          clarification_reason: null,
          last_changed_by: OFFICE_USER_ID,
          created_at: "2026-08-01T00:00:00Z",
          updated_at: "2026-08-02T00:00:00Z",
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantWorkflow(APPLICANT_ID, "Mannheim");

    expect(result).toEqual({
      status: "missing_info_requested",
      clarificationReason: null,
      lastChangedBy: OFFICE_USER_ID,
      createdAt: "2026-08-01T00:00:00Z",
      updatedAt: "2026-08-02T00:00:00Z",
    });
    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_workflow", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
  });

  test("returns null when no workflow row exists (applicant still in_progress) — not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantWorkflow(APPLICANT_ID, "Mannheim");

    expect(result).toBeNull();
  });

  test("a null data response also returns null", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await getOfficeApplicantWorkflow(APPLICANT_ID, "Mannheim");

    expect(result).toBeNull();
  });

  test("an RPC error throws a generic Error, never the raw message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002", message: "applicant not found for internal-id" } });

    await expect(getOfficeApplicantWorkflow(APPLICANT_ID, "Mannheim")).rejects.toThrow();
    await expect(getOfficeApplicantWorkflow(APPLICANT_ID, "Mannheim")).rejects.not.toThrow(/internal-id/);
  });
});

describe("getOfficeApplicantWorkflowHistory", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps every row to the camelCase DTO, preserving order", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          event_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          from_status: null,
          to_status: "new",
          changed_by: null,
          reason: null,
          created_at: "2026-08-01T00:00:00Z",
        },
        {
          event_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          from_status: "new",
          to_status: "missing_info_requested",
          changed_by: OFFICE_USER_ID,
          reason: "Bitte Steuer-ID nachreichen",
          created_at: "2026-08-02T00:00:00Z",
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantWorkflowHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([
      {
        eventId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        fromStatus: null,
        toStatus: "new",
        changedBy: null,
        reason: null,
        createdAt: "2026-08-01T00:00:00Z",
      },
      {
        eventId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        fromStatus: "new",
        toStatus: "missing_info_requested",
        changedBy: OFFICE_USER_ID,
        reason: "Bitte Steuer-ID nachreichen",
        createdAt: "2026-08-02T00:00:00Z",
      },
    ]);
  });

  test("empty history returns an empty array, not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantWorkflowHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([]);
  });

  test("an RPC error throws a generic Error", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "boom" } });

    await expect(getOfficeApplicantWorkflowHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow();
  });
});

describe("transitionOfficeApplicantWorkflow", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a successful simple transition sends a null clarification reason", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "supplied", "Mannheim");

    // Committed status returned; a non-clarification transition leaves the stored reason unchanged (null here).
    expect(result).toEqual({ success: true, workflow: { status: "supplied", newClarificationReason: null } });
    expect(rpcMock).toHaveBeenCalledWith("office_transition_applicant_workflow", {
      p_applicant_id: APPLICANT_ID,
      p_target_status: "supplied",
      p_office_user_id: OFFICE_USER_ID,
      p_clarification_reason: null,
      p_office_branch: "Mannheim",
    });
  });

  test("a missing_info_requested transition trims the reason before sending it", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "missing_info_requested",
      "Mannheim",
      "  Bitte Steuer-ID nachreichen  ",
    );

    expect(result).toEqual({
      success: true,
      workflow: { status: "missing_info_requested", newClarificationReason: "Bitte Steuer-ID nachreichen" },
    });
    expect(rpcMock).toHaveBeenCalledWith("office_transition_applicant_workflow", {
      p_applicant_id: APPLICANT_ID,
      p_target_status: "missing_info_requested",
      p_office_user_id: OFFICE_USER_ID,
      p_clarification_reason: "Bitte Steuer-ID nachreichen",
      p_office_branch: "Mannheim",
    });
  });

  test("a missing clarification reason never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "missing_info_requested",
      "Mannheim",
    );

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a whitespace-only clarification reason never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "missing_info_requested",
      "Mannheim",
      "   ",
    );

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a clarification reason over 2000 characters never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "missing_info_requested",
      "Mannheim",
      "x".repeat(2001),
    );

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a clarification reason is ignored (not sent) for a non-clarification transition", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "export_ready",
      "Mannheim",
      "this should be ignored",
    );

    expect(rpcMock).toHaveBeenCalledWith(
      "office_transition_applicant_workflow",
      expect.objectContaining({ p_clarification_reason: null }),
    );
  });

  test("a P0003 (state conflict) error maps to the stale-state message", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0003", message: "transition from new to supplied is not allowed" },
    });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "export_ready", "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("geändert");
    }
  });

  test("a P0006 (Ticket T11 required-document gate) error maps to its own actionable message, not the generic stale-state one", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0006", message: "required documents are not all verified for internal-id-123" },
    });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "export_ready", "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("erforderlichen Dokumente");
      expect(result.error).not.toContain("geändert");
    }
  });

  test("a P0002 (not found) error maps to the generic message, not the raw detail", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002", message: "workflow not found for internal-id-123" } });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "supplied", "Mannheim");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).not.toContain("internal-id-123");
    }
  });

  test("an invalid applicantId/officeUserId never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(INVALID_ID, OFFICE_USER_ID, "supplied", "Mannheim");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
