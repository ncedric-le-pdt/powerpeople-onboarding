import { describe, expect, test, vi } from "vitest";
import { getZvooveEmployee } from "@/lib/zvoove/employee-service";

vi.mock("server-only", () => ({}));

const zvooveGetMock = vi.fn();
vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: (...args: unknown[]) => zvooveGetMock(...args),
}));

describe("getZvooveEmployee", () => {
  test("requests GET /temp-staffing-de/v5/employees/{id} with the given identifier", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { id: 1, officeId: 100, firstName: "A", lastName: "B" },
    });

    await getZvooveEmployee("100006887");

    expect(zvooveGetMock).toHaveBeenCalledWith("/temp-staffing-de/v5/employees/100006887");
  });

  test("returns the validated employee on a well-formed 200 response", async () => {
    zvooveGetMock.mockResolvedValueOnce({
      success: true,
      data: { id: 100006887, officeId: 100, firstName: "Cedric", lastName: "Testperson", email: null },
    });

    const result = await getZvooveEmployee("100006887");

    expect(result).toEqual({
      success: true,
      employee: { id: 100006887, officeId: 100, firstName: "Cedric", lastName: "Testperson", email: null },
    });
  });

  test("propagates a transport-layer error untouched (e.g. not_found)", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

    const result = await getZvooveEmployee("does-not-exist");

    expect(result).toEqual({ success: false, error: { code: "not_found", status: 404 } });
  });

  test("a schema-invalid 200 response is reported as invalid_response, not thrown", async () => {
    zvooveGetMock.mockResolvedValueOnce({ success: true, data: { id: "not-a-number" } });

    const result = await getZvooveEmployee("100006887");

    expect(result).toEqual({ success: false, error: { code: "invalid_response" } });
  });
});
