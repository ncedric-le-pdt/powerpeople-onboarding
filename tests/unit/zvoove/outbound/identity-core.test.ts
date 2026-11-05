import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGet: vi.fn() }));

import { zvooveGet } from "@/lib/zvoove/http-client";
import { getZvooveEmployeeFull } from "@/lib/zvoove/outbound/full-fetch";
import {
  resolvePersonalnummerIdentity,
  resolvePersonalnummerIdentityCore,
} from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { logIdentityReadFailure } from "@/lib/zvoove/outbound/identity-read-diagnostic";

const mockGet = vi.mocked(zvooveGet);
const PERSONALNUMMER = "300006125";
const RESOURCE_ID = "987654321";
const ATTEMPT_ID = "22222222-2222-2222-2222-222222222222";
const SECRET = "SECRET-RESPONSE-VALUE";

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  mockGet.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errorSpy.mockRestore());

const notFound = { success: false as const, error: { code: "not_found", status: 404 } } as never;
const ok = (data: unknown) => ({ success: true as const, data }) as never;

// Realistic live-shaped employee: digit-string addressId, unmodeled extras.
function liveEmployee(overrides: Record<string, unknown> = {}) {
  return {
    id: 987654321,
    officeId: 100,
    firstName: "Vorname",
    lastName: "Nachname",
    externalPayrollEmployeeNumber: 300006125,
    maritalStatus: "Married",
    userId: 5,
    address: { addressId: "123456789012", street: "Weg", streetNumber: "1", zipCode: "10115", cityName: "Berlin", countryCode: "DE" },
    privacySettings: { marketing: true },
    ...overrides,
  };
}

describe("employee full schema", () => {
  test("accepts a digit-string addressId (live shape)", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee()));
    expect((await getZvooveEmployeeFull(RESOURCE_ID)).success).toBe(true);
  });

  test("still accepts a numeric addressId", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ address: { addressId: 5 } })));
    expect((await getZvooveEmployeeFull(RESOURCE_ID)).success).toBe(true);
  });

  test("a non-digit addressId still fails strictly for the full schema, with path/code/type only", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ address: { addressId: SECRET } })));
    const result = await getZvooveEmployeeFull(RESOURCE_ID);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.responseFailure).toBe("schema_validation_failed");
      expect(result.error.schemaIssues).toEqual([{ path: "address.addressId", code: "invalid_format", received: "string" }]);
      expect(JSON.stringify(result.error)).not.toContain(SECRET);
    }
  });

  test("a missing required key is reported as missing", async () => {
    const body: Record<string, unknown> = liveEmployee();
    delete body.firstName;
    mockGet.mockResolvedValueOnce(ok(body));
    const result = await getZvooveEmployeeFull(RESOURCE_ID);
    expect(result.success === false && result.error.schemaIssues).toEqual([{ path: "firstName", code: "invalid_type", received: "missing" }]);
  });
});

describe("resolvePersonalnummerIdentityCore", () => {
  test("an unrelated invalid optional profile field does not block the document identity", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ maritalStatus: "SomethingNew", dispatcherId: 12, address: { addressId: SECRET } })));
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "employee", RESOURCE_ID)).toEqual({
      resolved: true,
      resourceType: "employee",
      resourceId: RESOURCE_ID,
      changed: false,
    });
  });

  test("the same payload still fails the full resolver (structured updates stay strict)", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ maritalStatus: "SomethingNew" })));
    expect(await resolvePersonalnummerIdentity(PERSONALNUMMER, "employee", RESOURCE_ID)).toEqual({ resolved: false, errorCode: "zvoove_response_incompatible" });
  });

  test("candidate 404 then employee fallback resolves with changed=true", async () => {
    mockGet.mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok(liveEmployee()));
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "candidate", RESOURCE_ID)).toEqual({
      resolved: true,
      resourceType: "employee",
      resourceId: RESOURCE_ID,
      changed: true,
    });
  });

  test("a non-integer id is a failure, never coerced", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ id: "987654321" })));
    const identity = await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "employee", RESOURCE_ID);
    expect(identity).toEqual({ resolved: false, errorCode: "zvoove_response_incompatible" });
  });

  test("a missing id is a failure", async () => {
    const body: Record<string, unknown> = liveEmployee();
    delete body.id;
    mockGet.mockResolvedValueOnce(ok(body));
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "employee", RESOURCE_ID)).toEqual({ resolved: false, errorCode: "zvoove_response_incompatible" });
  });

  test("Personalnummer mismatch still fails closed", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ externalPayrollEmployeeNumber: 111111111 })));
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "employee", RESOURCE_ID)).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
  });

  test("a missing externalPayrollEmployeeNumber never matches", async () => {
    const body: Record<string, unknown> = liveEmployee();
    delete body.externalPayrollEmployeeNumber;
    mockGet.mockResolvedValueOnce(ok(body));
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "employee", RESOURCE_ID)).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
  });

  test("candidate_id source matches the live id, not externalPayrollEmployeeNumber", async () => {
    mockGet.mockResolvedValueOnce(ok(liveEmployee({ externalPayrollEmployeeNumber: null })));
    const identity = await resolvePersonalnummerIdentityCore(RESOURCE_ID, "employee", RESOURCE_ID, "candidate_id");
    expect(identity).toMatchObject({ resolved: true, resourceType: "employee" });
  });

  test("fallback mismatch fails closed", async () => {
    mockGet.mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok(liveEmployee({ externalPayrollEmployeeNumber: 1 })));
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "candidate", RESOURCE_ID)).toEqual({
      resolved: false,
      errorCode: "personalnummer_mismatch_after_fallback",
    });
  });

  test("both 404 requires reconciliation, no further lookup", async () => {
    mockGet.mockResolvedValueOnce(notFound).mockResolvedValueOnce(notFound);
    expect(await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "candidate", RESOURCE_ID)).toEqual({
      resolved: false,
      errorCode: "zvoove_identity_reconciliation_required",
    });
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  test("a core schema failure at the fallback logs only paths, codes and types", async () => {
    mockGet.mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok({ id: SECRET, externalPayrollEmployeeNumber: 300006125 }));
    const identity = await resolvePersonalnummerIdentityCore(PERSONALNUMMER, "candidate", RESOURCE_ID);
    logIdentityReadFailure(identity, ATTEMPT_ID);
    const event = errorSpy.mock.calls.find((c: unknown[]) => c[0] === "zvoove_identity_read_failed");
    expect(event?.[1]).toMatchObject({
      operation: "employee_get",
      stage: "fallback",
      code: "invalid_response",
      responseFailure: "schema_validation_failed",
      schemaIssues: [{ path: "id", code: "invalid_type", received: "string" }],
      correlationId: ATTEMPT_ID,
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(SECRET);
  });
});
