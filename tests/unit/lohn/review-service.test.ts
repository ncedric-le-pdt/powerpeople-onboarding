import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock, deliverMock, storageMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  deliverMock: vi.fn(),
  storageMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, storage: { from: storageMock } }),
}));
vi.mock("@/lib/office/document-review-service", () => ({ deliverRejectionNotification: deliverMock }));
vi.mock("@/lib/supabase/urls", () => ({ toPublicStorageUrl: (url: string) => url }));

import {
  checkLohnDocument,
  completeLohnReview,
  getLohnApplicantReview,
  getLohnDocumentDownloadUrl,
  getLohnReviewCounts,
  getLohnReviewProgress,
  listLohnReviews,
  parseLohnListPage,
  rejectLohnDocument,
  retryLohnRejectionNotification,
} from "@/lib/lohn/review-service";

const USER = "11111111-1111-4111-8111-111111111111";
const APPLICANT = "22222222-2222-4222-8222-222222222222";
const DOC = "33333333-3333-4333-8333-333333333333";

beforeEach(() => {
  rpcMock.mockReset();
  deliverMock.mockReset();
  storageMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("read functions", () => {
  test("counts: maps the RPC row; the caller supplies only the user id (never a branch)", async () => {
    rpcMock.mockResolvedValue({ data: [{ exported_count: "3", recent_count: 1, completed_count: 7, pending_count: "2", nachreichung_count: 3, outstanding_item_count: "5" }], error: null });
    expect(await getLohnReviewCounts(USER)).toEqual({ exported: 3, recent: 1, completed: 7, pending: 2, nachreichung: 3, outstandingItems: 5 });
    expect(rpcMock).toHaveBeenCalledWith("lohn_get_review_counts", { p_lohn_user_id: USER });
  });

  test("counts: a failure throws, it never renders as zeros", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "42501" } });
    await expect(getLohnReviewCounts(USER)).rejects.toThrow();
  });

  test("list: maps items and paging", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [
            {
              applicant_id: APPLICANT,
              first_name: "Anna",
              last_name: "Beispiel",
              state: "recent",
              exported_at: "2026-10-01T10:00:00Z",
              last_completed_at: "2026-10-02T10:00:00Z",
              last_document_export_at: "2026-10-03T10:00:00Z",
              new_document_count: 2,
              activity_at: "2026-10-03T10:00:00Z",
            },
          ],
          total_count: "9",
        },
      ],
      error: null,
    });
    const result = await listLohnReviews(USER, "recent", 2, 5);
    expect(rpcMock).toHaveBeenCalledWith("lohn_list_reviews", { p_lohn_user_id: USER, p_state: "recent", p_page: 2, p_page_size: 5, p_search: null });
    expect(result.totalCount).toBe(9);
    expect(result.items[0]).toMatchObject({ applicantId: APPLICANT, state: "recent", newDocumentCount: 2 });
  });

  test("applicant review: P0002 is 'not_found' (missing, other branch and not-a-work-item look the same); other errors throw", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002" } });
    expect(await getLohnApplicantReview(USER, APPLICANT)).toEqual({ status: "not_found" });
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42501" } });
    await expect(getLohnApplicantReview(USER, APPLICANT)).rejects.toThrow();
  });

  test("parseLohnListPage normalizes untrusted input", () => {
    expect(parseLohnListPage(undefined)).toBe(1);
    expect(parseLohnListPage("3")).toBe(3);
    expect(parseLohnListPage(["4", "5"])).toBe(4);
    for (const bad of ["0", "-1", "abc", "1.5", "99999999"]) expect(parseLohnListPage(bad)).toBe(1);
  });
});

describe("completeLohnReview", () => {
  test("passes the seen document versions and reports whether anything changed", async () => {
    rpcMock.mockResolvedValue({ data: [{ completion_id: "c1", changed: false }], error: null });
    expect(await completeLohnReview(USER, APPLICANT, [DOC])).toEqual({ success: true, changed: false });
    expect(rpcMock).toHaveBeenCalledWith("lohn_complete_applicant_review", {
      p_lohn_user_id: USER,
      p_applicant_id: APPLICANT,
      p_acknowledged_document_ids: [DOC],
    });
  });

  test("rejects malformed ids before touching the database", async () => {
    expect((await completeLohnReview(USER, "nope", [])).success).toBe(false);
    expect((await completeLohnReview(USER, APPLICANT, ["nope"])).success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("maps database errors to fixed German messages without leaking codes", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", message: "internal detail" } });
    const result = await completeLohnReview(USER, APPLICANT, []);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain("internal detail");
  });

  test("the unchecked-documents gate (P0007) gets its own message, distinct from the not-reviewable one", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0007", hint: "unchecked_documents", message: "internal detail" } });
    const gate = await completeLohnReview(USER, APPLICANT, [DOC]);
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", message: "x" } });
    const stale = await completeLohnReview(USER, APPLICANT, [DOC]);

    expect(gate).toEqual({ success: false, error: expect.stringContaining("Dokumente, die geprüft werden müssen") });
    expect(JSON.stringify(gate)).not.toMatch(/internal detail|P0007|unchecked_documents/);
    expect(gate).not.toEqual(stale);
  });
});

describe("getLohnReviewProgress", () => {
  const ROW = {
    total: 5,
    accepted: 1,
    grandfathered: 1,
    unchecked: 2,
    lohn_rejected_open: 1,
    can_complete: false,
    blocking_reason: "unchecked",
  };

  test("calls lohn_get_review_progress with the session user and applicant and maps every field", async () => {
    rpcMock.mockResolvedValue({ data: [ROW], error: null });
    expect(await getLohnReviewProgress(USER, APPLICANT)).toEqual({
      status: "found",
      progress: {
        total: 5,
        accepted: 1,
        grandfathered: 1,
        unchecked: 2,
        lohnRejectedOpen: 1,
        canComplete: false,
        blockingReason: "unchecked",
      },
    });
    expect(rpcMock).toHaveBeenCalledWith("lohn_get_review_progress", { p_lohn_user_id: USER, p_applicant_id: APPLICANT });
  });

  test("keeps the RPC's values: an empty set can complete with a NULL blocking reason", async () => {
    rpcMock.mockResolvedValue({
      data: [{ total: 0, accepted: 0, grandfathered: 0, unchecked: 0, lohn_rejected_open: 0, can_complete: true, blocking_reason: null }],
      error: null,
    });
    expect(await getLohnReviewProgress(USER, APPLICANT)).toEqual({
      status: "found",
      progress: { total: 0, accepted: 0, grandfathered: 0, unchecked: 0, lohnRejectedOpen: 0, canComplete: true, blockingReason: null },
    });
  });

  test("P0002 is 'not_found'; every other failure and an empty response throw (never a default)", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });
    expect(await getLohnReviewProgress(USER, APPLICANT)).toEqual({ status: "not_found" });

    rpcMock.mockResolvedValue({ data: null, error: { code: "42501" } });
    await expect(getLohnReviewProgress(USER, APPLICANT)).rejects.toThrow("Failed to load lohn review progress");

    rpcMock.mockResolvedValue({ data: [], error: null });
    await expect(getLohnReviewProgress(USER, APPLICANT)).rejects.toThrow("Failed to load lohn review progress");
  });
});

describe("checkLohnDocument", () => {
  test("calls the accept RPC", async () => {
    rpcMock.mockResolvedValue({ data: DOC, error: null });
    expect(await checkLohnDocument(USER, APPLICANT, DOC)).toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("lohn_check_document", {
      p_lohn_user_id: USER,
      p_applicant_id: APPLICANT,
      p_document_id: DOC,
    });
  });
});

describe("rejectLohnDocument", () => {
  const rpcRow = {
    reminder_id: "r1",
    recipient_email: "anna@example.invalid",
    document_type: "residence_permit",
    rejection_reason: "Unleserlich",
    should_notify: true,
  };

  test("requires a reason: empty, whitespace and over-long reasons never reach the database", async () => {
    for (const reason of ["", "   \n", "x".repeat(1001)]) {
      const result = await rejectLohnDocument(USER, APPLICANT, DOC, reason);
      expect(result.success).toBe(false);
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("rejects through the Lohn RPC and sends the applicant email via the shared Nachreichung notification", async () => {
    rpcMock.mockResolvedValue({ data: [rpcRow], error: null });
    deliverMock.mockResolvedValue("sent");

    const result = await rejectLohnDocument(USER, APPLICANT, DOC, "  Unleserlich  ");

    expect(rpcMock).toHaveBeenCalledWith("lohn_reject_document_and_request_replacement", {
      p_lohn_user_id: USER,
      p_applicant_id: APPLICANT,
      p_document_id: DOC,
      p_rejection_reason: "Unleserlich",
    });
    expect(deliverMock).toHaveBeenCalledWith(APPLICANT, rpcRow);
    expect(result).toEqual({ success: true, notification: "sent", rejectionReason: "Unleserlich" });
  });

  test("a failed email does not undo the rejection and stays retryable", async () => {
    rpcMock.mockResolvedValue({ data: [rpcRow], error: null });
    deliverMock.mockResolvedValue("failed");
    expect(await rejectLohnDocument(USER, APPLICANT, DOC, "Unleserlich")).toMatchObject({ success: true, notification: "failed" });
  });

  test("a running Zvoove export yields a retry-later message and sends nothing", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0005" } });
    const result = await rejectLohnDocument(USER, APPLICANT, DOC, "Unleserlich");
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("Zvoove-Export") });
    expect(deliverMock).not.toHaveBeenCalled();
  });

  test("a database-side reason rejection (P0004) maps to the reason message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0004" } });
    expect(await rejectLohnDocument(USER, APPLICANT, DOC, "ok")).toMatchObject({
      success: false,
      error: expect.stringContaining("Ablehnungsgrund"),
    });
  });

  test("an unexpected empty response is a failure, not a silent success", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });
    expect((await rejectLohnDocument(USER, APPLICANT, DOC, "Unleserlich")).success).toBe(false);
    expect(deliverMock).not.toHaveBeenCalled();
  });
});

describe("retryLohnRejectionNotification", () => {
  test("re-delivers only what the RPC claims", async () => {
    rpcMock.mockResolvedValue({
      data: [{ reminder_id: "r1", recipient_email: "a@example.invalid", document_type: "x", rejection_reason: "y", should_notify: false }],
      error: null,
    });
    deliverMock.mockResolvedValue("already_handled");
    expect(await retryLohnRejectionNotification(USER, APPLICANT, DOC)).toEqual({ success: true, notification: "already_handled" });
  });
});

describe("getLohnDocumentDownloadUrl", () => {
  test("authorizes through the RPC first and never exposes the storage path", async () => {
    rpcMock.mockResolvedValue({ data: "applicant/path.png", error: null });
    const createSignedUrl = vi.fn().mockResolvedValue({ data: { signedUrl: "http://127.0.0.1:54321/storage/v1/object/sign/x?token=t" }, error: null });
    storageMock.mockReturnValue({ createSignedUrl });

    const result = await getLohnDocumentDownloadUrl(USER, APPLICANT, DOC);

    expect(rpcMock).toHaveBeenCalledWith("lohn_get_document_storage_path", {
      p_lohn_user_id: USER,
      p_applicant_id: APPLICANT,
      p_document_id: DOC,
    });
    expect(createSignedUrl).toHaveBeenCalledWith("applicant/path.png", 300);
    expect(result.success).toBe(true);
    expect(JSON.stringify(result)).not.toContain("applicant/path.png");
  });

  test("a denied authorization never reaches Storage", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });
    expect((await getLohnDocumentDownloadUrl(USER, APPLICANT, DOC)).success).toBe(false);
    expect(storageMock).not.toHaveBeenCalled();
  });
});
