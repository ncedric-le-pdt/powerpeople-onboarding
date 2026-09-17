import { describe, expect, test, vi } from "vitest";
import { getZvooveCandidate } from "@/lib/zvoove/candidate-service";

// vi.mock calls are hoisted above the imports above by Vitest's own
// transform, so both of these apply before candidate-service.ts (and
// its own "server-only" import) is evaluated, despite appearing below
// the import above in source order.
vi.mock("server-only", () => ({}));

const zvooveGetMock = vi.fn();
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: (...args: unknown[]) => zvooveGetMock(...args),
}));

describe("getZvooveCandidate", () => {
  test("requests GET /temp-staffing-de/v3/candidates/{id} with the given identifier", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { id: 1, officeId: 100, firstName: "A", lastName: "B" },
    });

    await getZvooveCandidate("100007136");

    expect(zvooveGetMock).toHaveBeenCalledWith("/temp-staffing-de/v3/candidates/100007136");
  });

  test("returns the validated candidate on a well-formed 200 response", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { id: 100007136, officeId: 100, firstName: "Jasin", lastName: "Testperson", email: null },
    });

    const result = await getZvooveCandidate("100007136");

    expect(result).toEqual({
      success: true,
      candidate: { id: 100007136, officeId: 100, firstName: "Jasin", lastName: "Testperson", email: null },
    });
  });

  test("propagates a transport-layer error untouched (e.g. not_found)", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

    const result = await getZvooveCandidate("does-not-exist");

    expect(result).toEqual({ success: false, error: { code: "not_found", status: 404 } });
  });

  test("a schema-invalid 200 response is reported as invalid_response, not thrown", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: { id: "not-a-number" } });

    const result = await getZvooveCandidate("100007136");

    expect(result).toEqual({ success: false, error: { code: "invalid_response" } });
  });
});
