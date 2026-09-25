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

describe("resolvePersonalnummerIdentity — personalnummer_source provenance (Ticket 1)", () => {
  test("default source (omitted) behaves exactly like today's externalPayrollEmployeeNumber verification", async () => {
    mockGetCandidate.mockResolvedValue({ success: true, candidate: candidateFixture(300006125) as never });

    const result = await resolvePersonalnummerIdentity("300006125", "candidate", "300006125");
    expect(result).toMatchObject({ resolved: true, resourceType: "candidate" });
  });

  test("candidate_id source: verifies against the live resource's own id, matching Zvoove UI Personalnummer semantics for the Cockpit-transfer workflow", async () => {
    // externalPayrollEmployeeNumber is null, exactly like the two
    // live-observed candidates (100007158/100007159) at transfer time —
    // must not block verification in candidate_id mode.
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: { id: 100007159, officeId: 100, firstName: "Marianne", lastName: "Musterfrau", externalPayrollEmployeeNumber: null } as never,
    });

    const result = await resolvePersonalnummerIdentity("100007159", "candidate", "100007159", "candidate_id");
    expect(result).toMatchObject({ resolved: true, resourceType: "candidate", resourceId: "100007159", changed: false });
  });

  test("candidate_id source: a live externalPayrollEmployeeNumber that happens to differ never causes a false mismatch", async () => {
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: { id: 100007158, officeId: 100, firstName: "Maximilian", lastName: "Mustermann", externalPayrollEmployeeNumber: 999999 } as never,
    });

    const result = await resolvePersonalnummerIdentity("100007158", "candidate", "100007158", "candidate_id");
    expect(result).toMatchObject({ resolved: true, resourceType: "candidate" });
  });

  test("candidate_id source: mismatch against the live id fails closed, exactly like legacy mismatch behavior", async () => {
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: { id: 999999999, officeId: 100, firstName: "Someone", lastName: "Else", externalPayrollEmployeeNumber: null } as never,
    });

    const result = await resolvePersonalnummerIdentity("100007158", "candidate", "100007158", "candidate_id");
    expect(result).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
  });

  test("candidate_id source: legacy externalPayrollEmployeeNumber match is irrelevant — only the live id counts", async () => {
    // If this were still comparing against externalPayrollEmployeeNumber
    // the stored value would "match" and incorrectly resolve — proving
    // the source switch actually changes which field is checked.
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: { id: 999999999, officeId: 100, firstName: "Someone", lastName: "Else", externalPayrollEmployeeNumber: 100007158 } as never,
    });

    const result = await resolvePersonalnummerIdentity("100007158", "candidate", "100007158", "candidate_id");
    expect(result).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
  });

  test("employee stored type with candidate_id source verifies against the live employee's own id", async () => {
    mockGetEmployee.mockResolvedValue({
      success: true,
      employee: { id: 100007158, officeId: 100, firstName: "Maximilian", lastName: "Mustermann", externalPayrollEmployeeNumber: null } as never,
    });

    const result = await resolvePersonalnummerIdentity("100007158", "employee", "100007158", "candidate_id");
    expect(result).toMatchObject({ resolved: true, resourceType: "employee" });
    expect(mockGetCandidate).not.toHaveBeenCalled();
  });
});
