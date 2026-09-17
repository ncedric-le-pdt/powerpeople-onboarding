import { describe, expect, test, vi } from "vitest";
import { getZvooveCandidateChangelogPage } from "@/lib/zvoove/inbound/changelog-service";

vi.mock("server-only", () => ({}));

const zvooveGetMock = vi.fn();
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: (...args: unknown[]) => zvooveGetMock(...args),
}));

describe("getZvooveCandidateChangelogPage", () => {
  test("sends From/To/PageNumber/PageSize, OnlyLatestPerCandidate=false (never collapsed), and NEVER LastId", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { metadata: { pageNumber: 1, pageSize: 20, totalPages: 1, totalRecords: 0 }, data: [] },
    });

    await getZvooveCandidateChangelogPage({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z", pageNumber: 1 });

    expect(zvooveGetMock).toHaveBeenCalledTimes(1);
    const [path] = zvooveGetMock.mock.calls[0] as [string];
    expect(path).toContain("/temp-staffing-de/v3/candidates/changelog?");
    expect(path).toContain("From=2026-01-01T00%3A00%3A00.000Z");
    expect(path).toContain("To=2026-01-02T00%3A00%3A00.000Z");
    // Deliberately false: "true" would let Zvoove collapse a candidate's
    // changelog entries down to just its latest one per the window,
    // which could hide an "Inserted" event behind a later "Updated" —
    // see the fix note in changelog-service.ts.
    expect(path).toContain("OnlyLatestPerCandidate=false");
    expect(path).toContain("PageNumber=1");
    expect(path).toContain("PageSize=20");
    expect(path).not.toContain("LastId");
  });

  test("defaults PageSize to 20 (the documented max) when not given", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { metadata: { pageNumber: 1, pageSize: 20, totalPages: 1, totalRecords: 0 }, data: [] },
    });

    await getZvooveCandidateChangelogPage({ from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z", pageNumber: 1 });

    const [path] = zvooveGetMock.mock.calls[0] as [string];
    expect(path).toContain("PageSize=20");
  });

  test("returns validated page data on a well-formed response", async () => {
    const body = {
      metadata: { pageNumber: 1, pageSize: 20, totalPages: 1, totalRecords: 1 },
      data: [{ candidateId: 100007136, status: "Inserted", lastEditDate: "2026-06-11T09:19:22.980Z" }],
    };
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: body });

    const result = await getZvooveCandidateChangelogPage({ from: "x", to: "y", pageNumber: 1 });

    expect(result).toEqual({ success: true, page: body });
  });

  test("propagates a transport-layer error untouched", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await getZvooveCandidateChangelogPage({ from: "x", to: "y", pageNumber: 1 });

    expect(result).toEqual({ success: false, error: { code: "server_error", status: 500 } });
  });

  test("a schema-invalid response is reported as invalid_response, not thrown", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: { metadata: {}, data: "not-an-array" } });

    const result = await getZvooveCandidateChangelogPage({ from: "x", to: "y", pageNumber: 1 });

    expect(result).toEqual({ success: false, error: { code: "invalid_response" } });
  });

  test("accepts null data (no changelog entries in this window)", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { metadata: { pageNumber: 1, pageSize: 20, totalPages: 0, totalRecords: 0 }, data: null },
    });

    const result = await getZvooveCandidateChangelogPage({ from: "x", to: "y", pageNumber: 1 });

    expect(result.success).toBe(true);
  });

  test("rejects an unknown changelog status value", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: {
        metadata: { pageNumber: 1, pageSize: 20, totalPages: 1, totalRecords: 1 },
        data: [{ candidateId: 1, status: "SomethingUndocumented", lastEditDate: null }],
      },
    });

    const result = await getZvooveCandidateChangelogPage({ from: "x", to: "y", pageNumber: 1 });

    expect(result).toEqual({ success: false, error: { code: "invalid_response" } });
  });
});
