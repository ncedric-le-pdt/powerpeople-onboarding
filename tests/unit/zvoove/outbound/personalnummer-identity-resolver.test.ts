import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { resolvePersonalnummerIdentity } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { getZvooveCandidateFull, getZvooveEmployeeFull } from "@/lib/zvoove/outbound/full-fetch";

vi.mock("@/lib/zvoove/outbound/full-fetch", () => ({
  getZvooveCandidateFull: vi.fn(),
  getZvooveEmployeeFull: vi.fn(),
}));

const mockGetCandidate = vi.mocked(getZvooveCandidateFull);
const mockGetEmployee = vi.mocked(getZvooveEmployeeFull);

function candidateFixture(externalPayrollEmployeeNumber: number | null) {
  return { id: 300006125, officeId: 100, firstName: "Jasin", lastName: "Beispiel", externalPayrollEmployeeNumber };
}

function employeeFixture(externalPayrollEmployeeNumber: number | null) {
  return { id: 300006125, officeId: 100, firstName: "Jasin", lastName: "Beispiel", externalPayrollEmployeeNumber };
}

beforeEach(() => {
  mockGetCandidate.mockReset();
  mockGetEmployee.mockReset();
});

describe("resolvePersonalnummerIdentity — Contract C", () => {
  test("same type/id + Personalnummer match -> confirmed unchanged", async () => {
    mockGetCandidate.mockResolvedValue({ success: true, candidate: candidateFixture(300006125) as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toMatchObject({ resolved: true, resourceType: "candidate", resourceId: "300006125", changed: false });
    expect(mockGetEmployee).not.toHaveBeenCalled();
  });

  test("same type/id + mismatch -> fails closed, no fallback", async () => {
    mockGetCandidate.mockResolvedValue({ success: true, candidate: candidateFixture(999999999) as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
    expect(mockGetEmployee).not.toHaveBeenCalled();
  });

  test("primary 404 -> same-ID other type + match -> confirmed transition", async () => {
    mockGetCandidate.mockResolvedValue({ success: false, error: { code: "not_found" } as never });
    mockGetEmployee.mockResolvedValue({ success: true, employee: employeeFixture(300006125) as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toMatchObject({ resolved: true, resourceType: "employee", resourceId: "300006125", changed: true });
  });

  test("primary 404 -> same-ID other type + mismatch -> fails closed", async () => {
    mockGetCandidate.mockResolvedValue({ success: false, error: { code: "not_found" } as never });
    mockGetEmployee.mockResolvedValue({ success: true, employee: employeeFixture(111111111) as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toEqual({ resolved: false, errorCode: "personalnummer_mismatch_after_fallback" });
  });

  test("both same-ID resource types 404 -> zvoove_identity_reconciliation_required, never a guess", async () => {
    mockGetCandidate.mockResolvedValue({ success: false, error: { code: "not_found" } as never });
    mockGetEmployee.mockResolvedValue({ success: false, error: { code: "not_found" } as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toEqual({ resolved: false, errorCode: "zvoove_identity_reconciliation_required" });
    // Never attempts any further lookup, list, or search beyond the one fallback GET.
    expect(mockGetCandidate).toHaveBeenCalledTimes(1);
    expect(mockGetEmployee).toHaveBeenCalledTimes(1);
  });

  test("primary non-404 error -> fails closed immediately, fallback never attempted", async () => {
    mockGetCandidate.mockResolvedValue({ success: false, error: { code: "timeout" } as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
    expect(mockGetEmployee).not.toHaveBeenCalled();
  });

  test("fallback non-404 error -> fails closed", async () => {
    mockGetCandidate.mockResolvedValue({ success: false, error: { code: "not_found" } as never });
    mockGetEmployee.mockResolvedValue({ success: false, error: { code: "server_error" } as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toEqual({ resolved: false, errorCode: "zvoove_read_failed" });
  });

  test("stored type employee: 404 falls back to candidate at the same id", async () => {
    mockGetEmployee.mockResolvedValue({ success: false, error: { code: "not_found" } as never });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: candidateFixture(300006125) as never });

    const result = await resolvePersonalnummerIdentity("300006125", "employee", "300006125");
    expect(result).toMatchObject({ resolved: true, resourceType: "candidate", changed: true });
  });
});
