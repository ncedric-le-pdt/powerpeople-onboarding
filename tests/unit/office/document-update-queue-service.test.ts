import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock }) }));

import { getOfficeDocumentUpdateQueue } from "@/lib/office/dashboard-service";

const ID = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  rpcMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("getOfficeDocumentUpdateQueue", () => {
  test("passes the branch and maps documents and information responses side by side", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          applicant_id: ID,
          first_name: "Anna",
          last_name: "Muster",
          needs_review: true,
          notification_failed: false,
          last_activity_at: "2026-11-05T10:00:00Z",
          documents: [{ requirement_id: "req", document_type: "work_permit", state: "waiting", reason: "requested", notification_failed: false, since: "2026-11-01T10:00:00Z" }],
          workflow_status: "missing_info_requested",
          information_responses: [{ request_id: "r1", answered_at: "2026-11-05T10:00:00Z" }],
          lifecycle_stage: "archive",
        },
      ],
      error: null,
    });

    const queue = await getOfficeDocumentUpdateQueue("Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_get_document_update_queue", { p_office_branch: "Mannheim", p_search: null });
    expect(queue).toEqual([
      {
        applicantId: ID,
        firstName: "Anna",
        lastName: "Muster",
        needsReview: true,
        notificationFailed: false,
        lastActivityAt: "2026-11-05T10:00:00Z",
        exported: false,
        lifecycleStage: "archive",
        manualWorkflowStatus: "missing_info_requested",
        informationResponses: [{ requestId: "r1", answeredAt: "2026-11-05T10:00:00Z" }],
        documents: [{ requirementId: "req", documentType: "work_permit", state: "waiting", reason: "requested", notificationFailed: false, since: "2026-11-01T10:00:00Z" }],
      },
    ]);
  });

  test("a row without information responses (null) maps to an empty list; document-only rows are unchanged", async () => {
    rpcMock.mockResolvedValue({
      data: [
        { applicant_id: ID, first_name: null, last_name: null, needs_review: false, notification_failed: false, last_activity_at: null, documents: [], workflow_status: null, information_responses: null },
      ],
      error: null,
    });
    const [item] = await getOfficeDocumentUpdateQueue("Hannover");
    expect(item.informationResponses).toEqual([]);
    expect(item.documents).toEqual([]);
  });

  test("a failing queue throws instead of looking empty", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(getOfficeDocumentUpdateQueue("Mannheim")).rejects.toThrow("Failed to load office document update queue");
  });
});
