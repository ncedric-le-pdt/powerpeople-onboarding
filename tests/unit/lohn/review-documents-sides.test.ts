import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock, fromMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), fromMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: rpcMock, from: fromMock }) }));
vi.mock("@/lib/office/document-review-service", () => ({ deliverRejectionNotification: vi.fn() }));
vi.mock("@/lib/supabase/urls", () => ({ toPublicStorageUrl: (url: string) => url }));

import { getLohnReviewDocuments } from "@/lib/lohn/review-service";

const rpcRow = (id: string, type: string) => ({
  document_id: id,
  requirement_id: "req-1",
  document_type: type,
  status: "verified",
  is_current: true,
  original_filename: `${id}.pdf`,
  uploaded_at: "2026-10-01T10:00:00Z",
  verified_at: "2026-10-01T11:00:00Z",
  rejection_reason: null,
  exported_at: "2026-10-01T12:00:00Z",
  zvoove_contact_id: 5,
  zvoove_contact_db_id: 0,
  is_acknowledged: false,
  lohn_decision: null,
  lohn_decision_reason: null,
  lohn_decision_at: null,
  lohn_decision_by_name: null,
  notification_unsent: false,
});

function sidesTable(result: { data: unknown; error?: unknown }) {
  const builder = { select: () => builder, in: () => Promise.resolve(result) };
  fromMock.mockReturnValue(builder);
}

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("getLohnReviewDocuments — front/back labels are display only", () => {
  test("each document carries its side; the review fields from the RPC are untouched", async () => {
    rpcMock.mockResolvedValue({ data: [rpcRow("d-front", "residence_permit"), rpcRow("d-back", "residence_permit"), rpcRow("d-old", "residence_permit")], error: null });
    sidesTable({ data: [{ id: "d-front", side: "front" }, { id: "d-back", side: "back" }, { id: "d-old", side: null }] });

    const documents = await getLohnReviewDocuments("lohn-user", "applicant");

    expect(documents.map((d) => [d.documentId, d.side])).toEqual([["d-front", "front"], ["d-back", "back"], ["d-old", null]]);
    expect(documents[0]).toMatchObject({ isCurrent: true, status: "verified", exportedAt: "2026-10-01T12:00:00Z", isAcknowledged: false, lohnDecision: null });
  });

  test("the side comes from a single-column select by the ids the (authorized) RPC returned", async () => {
    rpcMock.mockResolvedValue({ data: [rpcRow("d1", "residence_permit")], error: null });
    sidesTable({ data: [] });

    await getLohnReviewDocuments("lohn-user", "applicant");

    expect(fromMock).toHaveBeenCalledTimes(1);
    expect(fromMock).toHaveBeenCalledWith("applicant_documents");
  });

  test("a failing side lookup never breaks the review list: documents are returned without a label", async () => {
    rpcMock.mockResolvedValue({ data: [rpcRow("d1", "residence_permit")], error: null });
    fromMock.mockImplementation(() => {
      throw new Error("boom");
    });

    const documents = await getLohnReviewDocuments("lohn-user", "applicant");

    expect(documents).toHaveLength(1);
    expect(documents[0].side).toBeNull();
  });

  test("no documents: no lookup at all", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    expect(await getLohnReviewDocuments("lohn-user", "applicant")).toEqual([]);
    expect(fromMock).not.toHaveBeenCalled();
  });

  test("an unknown side value is ignored, not trusted", async () => {
    rpcMock.mockResolvedValue({ data: [rpcRow("d1", "residence_permit")], error: null });
    sidesTable({ data: [{ id: "d1", side: "diagonal" }] });

    expect((await getLohnReviewDocuments("lohn-user", "applicant"))[0].side).toBeNull();
  });
});
