import { describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

const zvooveGetMock = vi.fn();
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: (...args: unknown[]) => zvooveGetMock(...args),
}));

import { getZvooveCandidateList } from "@/lib/zvoove/candidate-list-service";

describe("getZvooveCandidateList", () => {
  test("builds the query string with OfficeIds, Statuses, and CreatedAfter", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: [] });

    await getZvooveCandidateList({ officeIds: [100], statuses: ["Applicant"], createdAfter: "2026-09-24" });

    const [path] = zvooveGetMock.mock.calls[0] as [string];
    expect(path).toContain("/temp-staffing-de/v1/candidates?");
    expect(path).toContain("OfficeIds=100");
    expect(path).toContain("Statuses=Applicant");
    expect(path).toContain("CreatedAfter=2026-09-24");
  });

  test("supports multiple office ids as repeated query parameters", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: [] });

    await getZvooveCandidateList({ officeIds: [100, 200], statuses: ["Applicant"], createdAfter: "2026-09-24" });

    const [path] = zvooveGetMock.mock.calls[0] as [string];
    const query = new URLSearchParams(path.split("?")[1]);
    expect(query.getAll("OfficeIds")).toEqual(["100", "200"]);
  });

  test("rejects an empty officeIds list without ever calling Zvoove — never an unscoped 'all candidates' request", async () => {
    const result = await getZvooveCandidateList({ officeIds: [], statuses: ["Applicant"], createdAfter: "2026-09-24" });

    expect(result).toEqual({ success: false, error: { code: "configuration_error" } });
    expect(zvooveGetMock).not.toHaveBeenCalled();
  });

  test("validates the response against the list schema and returns the parsed candidates", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: [{ candidateId: 100007158, name: "Maximilian Mustermann", status: "Applicant", officeId: 100, entryDate: null }],
    });

    const result = await getZvooveCandidateList({ officeIds: [100], statuses: ["Applicant"], createdAfter: "2026-09-24" });

    expect(result).toEqual({
      success: true,
      candidates: [{ candidateId: 100007158, name: "Maximilian Mustermann", status: "Applicant", officeId: 100, entryDate: null }],
    });
  });

  test("a malformed response fails closed as invalid_response, never thrown", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: { not: "an array" } });

    const result = await getZvooveCandidateList({ officeIds: [100], statuses: ["Applicant"], createdAfter: "2026-09-24" });

    expect(result).toEqual({ success: false, error: { code: "invalid_response" } });
  });

  test.each(["unauthorized", "forbidden", "rate_limited", "server_error", "timeout", "network_error"])(
    "propagates a %s error from the underlying client unchanged",
    async (code) => {
      zvooveGetMock.mockResolvedValueOnce({ success: false, error: { code } });

      const result = await getZvooveCandidateList({ officeIds: [100], statuses: ["Applicant"], createdAfter: "2026-09-24" });

      expect(result).toEqual({ success: false, error: { code } });
    },
  );
});
