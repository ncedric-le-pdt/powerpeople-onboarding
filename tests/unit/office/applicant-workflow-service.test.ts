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
          status: "in_review",
          clarification_reason: null,
          last_changed_by: OFFICE_USER_ID,
          created_at: "2026-08-01T00:00:00Z",
          updated_at: "2026-08-02T00:00:00Z",
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantWorkflow(APPLICANT_ID);

    expect(result).toEqual({
      status: "in_review",
      clarificationReason: null,
      lastChangedBy: OFFICE_USER_ID,
      createdAt: "2026-08-01T00:00:00Z",
      updatedAt: "2026-08-02T00:00:00Z",
    });
    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_workflow", { p_applicant_id: APPLICANT_ID });
  });

  test("returns null when no workflow row exists (applicant still in_progress) — not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantWorkflow(APPLICANT_ID);

    expect(result).toBeNull();
  });

  test("a null data response also returns null", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await getOfficeApplicantWorkflow(APPLICANT_ID);

    expect(result).toBeNull();
  });

  test("an RPC error throws a generic Error, never the raw message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002", message: "applicant not found for internal-id" } });

    await expect(getOfficeApplicantWorkflow(APPLICANT_ID)).rejects.toThrow();
    await expect(getOfficeApplicantWorkflow(APPLICANT_ID)).rejects.not.toThrow(/internal-id/);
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
          to_status: "submitted",
          changed_by: null,
          reason: null,
          created_at: "2026-08-01T00:00:00Z",
        },
        {
          event_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          from_status: "submitted",
          to_status: "in_review",
          changed_by: OFFICE_USER_ID,
          reason: null,
          created_at: "2026-08-02T00:00:00Z",
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantWorkflowHistory(APPLICANT_ID);

    expect(result).toEqual([
      {
        eventId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        fromStatus: null,
        toStatus: "submitted",
        changedBy: null,
        reason: null,
        createdAt: "2026-08-01T00:00:00Z",
      },
      {
        eventId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        fromStatus: "submitted",
        toStatus: "in_review",
        changedBy: OFFICE_USER_ID,
        reason: null,
        createdAt: "2026-08-02T00:00:00Z",
      },
    ]);
  });

  test("empty history returns an empty array, not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantWorkflowHistory(APPLICANT_ID);

    expect(result).toEqual([]);
  });

  test("an RPC error throws a generic Error", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "boom" } });

    await expect(getOfficeApplicantWorkflowHistory(APPLICANT_ID)).rejects.toThrow();
  });
});

describe("transitionOfficeApplicantWorkflow", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a successful simple transition sends a null clarification reason", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "in_review");

    expect(result).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("office_transition_applicant_workflow", {
      p_applicant_id: APPLICANT_ID,
      p_target_status: "in_review",
      p_office_user_id: OFFICE_USER_ID,
      p_clarification_reason: null,
    });
  });

  test("a clarification_required transition trims the reason before sending it", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "clarification_required",
      "  Bitte Ausweis nachreichen  ",
    );

    expect(result).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("office_transition_applicant_workflow", {
      p_applicant_id: APPLICANT_ID,
      p_target_status: "clarification_required",
      p_office_user_id: OFFICE_USER_ID,
      p_clarification_reason: "Bitte Ausweis nachreichen",
    });
  });

  test("a missing clarification reason never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "clarification_required");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a whitespace-only clarification reason never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "clarification_required",
      "   ",
    );

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a clarification reason over 2000 characters never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(
      APPLICANT_ID,
      OFFICE_USER_ID,
      "clarification_required",
      "x".repeat(2001),
    );

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a clarification reason is ignored (not sent) for a non-clarification transition", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "approved", "this should be ignored");

    expect(rpcMock).toHaveBeenCalledWith(
      "office_transition_applicant_workflow",
      expect.objectContaining({ p_clarification_reason: null }),
    );
  });

  test("a P0003 (state conflict) error maps to the stale-state message", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0003", message: "transition from submitted to approved is not allowed" },
    });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "approved");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("geändert");
    }
  });

  test("a P0002 (not found) error maps to the generic message, not the raw detail", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002", message: "workflow not found for internal-id-123" } });

    const result = await transitionOfficeApplicantWorkflow(APPLICANT_ID, OFFICE_USER_ID, "in_review");

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).not.toContain("internal-id-123");
    }
  });

  test("an invalid applicantId/officeUserId never reaches the RPC", async () => {
    const result = await transitionOfficeApplicantWorkflow(INVALID_ID, OFFICE_USER_ID, "in_review");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
