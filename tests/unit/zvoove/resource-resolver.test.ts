import { describe, expect, test, vi } from "vitest";
import { resolveZvooveResource } from "@/lib/zvoove/resource-resolver";

vi.mock("server-only", () => ({}));

const getZvooveCandidateMock = vi.fn();
vi.mock("@/lib/zvoove/candidate-service", () => ({
  getZvooveCandidate: (...args: unknown[]) => getZvooveCandidateMock(...args),
}));

const getZvooveEmployeeMock = vi.fn();
vi.mock("@/lib/zvoove/employee-service", () => ({
  getZvooveEmployee: (...args: unknown[]) => getZvooveEmployeeMock(...args),
}));

const CANDIDATE = { id: 100007136, officeId: 100, firstName: "Jasin", lastName: "Testperson", email: null };
const EMPLOYEE = { id: 100006887, officeId: 100, firstName: "Cedric", lastName: "Testperson", email: null };

describe("resolveZvooveResource", () => {
  test("candidate succeeds → returns the candidate resource; employee is never called", async () => {
    getZvooveCandidateMock.mockResolvedValueOnce({ success: true, candidate: CANDIDATE });

    const result = await resolveZvooveResource("100007136");

    expect(result).toEqual({
      success: true,
      resource: {
        found: true,
        resourceType: "candidate",
        resourceId: "100007136",
        officeId: 100,
        candidate: CANDIDATE,
      },
    });
    expect(getZvooveEmployeeMock).not.toHaveBeenCalled();
  });

  test("candidate 404 + employee success → returns the employee resource", async () => {
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });
    getZvooveEmployeeMock.mockResolvedValueOnce({ success: true, employee: EMPLOYEE });

    const result = await resolveZvooveResource("100006887");

    expect(result).toEqual({
      success: true,
      resource: {
        found: true,
        resourceType: "employee",
        resourceId: "100006887",
        officeId: 100,
        employee: EMPLOYEE,
      },
    });
    expect(getZvooveEmployeeMock).toHaveBeenCalledWith("100006887");
  });

  test("candidate 404 + employee 404 → typed not_found result (success, no resource)", async () => {
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });
    getZvooveEmployeeMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });

    const result = await resolveZvooveResource("unknown-id");

    expect(result).toEqual({ success: true, resource: { found: false } });
  });

  test.each([
    ["unauthorized", 401],
    ["forbidden", 403],
    ["rate_limited", 429],
    ["timeout", undefined],
    ["server_error", 500],
    ["invalid_response", undefined],
  ] as const)("candidate %s never triggers an employee lookup", async (code, status) => {
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code, status } });

    const result = await resolveZvooveResource("100007136");

    expect(result).toEqual({ success: false, error: { code, status } });
    expect(getZvooveEmployeeMock).not.toHaveBeenCalled();
  });

  test("if employee lookup fails with something other than not_found after a candidate 404, that failure is returned", async () => {
    getZvooveCandidateMock.mockResolvedValueOnce({ success: false, error: { code: "not_found", status: 404 } });
    getZvooveEmployeeMock.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await resolveZvooveResource("100006887");

    expect(result).toEqual({ success: false, error: { code: "server_error", status: 500 } });
  });
});
