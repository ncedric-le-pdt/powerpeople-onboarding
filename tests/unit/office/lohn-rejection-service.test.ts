import { beforeEach, describe, expect, test, vi } from "vitest";

const { fromMock } = vi.hoisted(() => ({ fromMock: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: fromMock }) }));

import { listLohnRejectedDocuments } from "@/lib/office/lohn-rejection-service";

function chain(result: { data: unknown; error: unknown }) {
  const eq2 = vi.fn().mockResolvedValue(result);
  const eq1 = vi.fn(() => ({ eq: eq2 }));
  fromMock.mockReturnValue({ select: vi.fn(() => ({ eq: eq1 })) });
  return { eq1, eq2 };
}

beforeEach(() => {
  fromMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("listLohnRejectedDocuments", () => {
  test("keys Lohn's reasons by document id, only for rejections", async () => {
    const { eq1, eq2 } = chain({ data: [{ applicant_document_id: "d1", rejection_reason: "Unleserlich" }], error: null });
    expect(await listLohnRejectedDocuments("a1")).toEqual({ d1: "Unleserlich" });
    expect(fromMock).toHaveBeenCalledWith("lohn_document_checks");
    expect(eq1).toHaveBeenCalledWith("applicant_id", "a1");
    expect(eq2).toHaveBeenCalledWith("decision", "rejected");
  });

  test("a failure degrades to no markers (secondary indicator)", async () => {
    chain({ data: null, error: { code: "XX000" } });
    expect(await listLohnRejectedDocuments("a1")).toEqual({});
  });
});
