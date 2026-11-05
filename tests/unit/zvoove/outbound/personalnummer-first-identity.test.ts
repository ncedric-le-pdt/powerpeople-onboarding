import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGet: vi.fn() }));

import { zvooveGet } from "@/lib/zvoove/http-client";
import { resolvePersonalnummerIdentityCore } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { mapDocumentsOnlyOutcome } from "@/lib/office/zvoove-export-service";

const mockGet = vi.mocked(zvooveGet);
const PERSONALNUMMER = "300006125";
const RESOURCE_ID = "987654321";

beforeEach(() => mockGet.mockReset());

const ok = (data: unknown) => ({ success: true as const, data }) as never;
const notFound = { success: false as const, error: { code: "not_found", status: 404 } } as never;

function live(overrides: Record<string, unknown> = {}) {
  return { id: 987654321, firstName: "Erika", lastName: "Mustermann", externalPayrollEmployeeNumber: 300006125, ...overrides };
}

const names = (firstName: string | null, lastName: string | null) => vi.fn(async () => ({ firstName, lastName }));
const resolve = (loader?: ReturnType<typeof names>, type: "candidate" | "employee" = "employee") =>
  resolvePersonalnummerIdentityCore(PERSONALNUMMER, type, RESOURCE_ID, "external_payroll_employee_number", loader);

const RESOLVED = { resolved: true, resourceType: "employee", resourceId: RESOURCE_ID, changed: false };

describe("Personalnummer-first document identity", () => {
  test("a correct Personalnummer is sufficient and never loads or compares names", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ firstName: "Someone", lastName: "Else" })));
    const loader = names("Erika", "Mustermann");
    expect(await resolve(loader)).toEqual(RESOLVED);
    expect(loader).not.toHaveBeenCalled();
  });

  test("a missing Personalnummer without a name signal is an inconclusive identity review, not a mismatch", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: null })));
    expect(await resolve()).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
  });

  test("an inconclusive Personalnummer with non-matching names stays unverified", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: undefined })));
    expect(await resolve(names("Erika", "Schmidt"))).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
  });

  test("a single matching name part is not enough", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: null, lastName: null })));
    expect(await resolve(names("Erika", "Mustermann"))).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
  });

  test("matching names never authorize an export when the record has no Personalnummer", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: null, firstName: " erika ", lastName: "MUSTERMANN" })));
    const identity = await resolve(names("Erika", "Mustermann"));
    expect(identity).toEqual({ resolved: false, errorCode: "personalnummer_name_match_unconfirmed" });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("matching names with a missing Personalnummer are blocked for a candidate record too", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: undefined })));
    expect(await resolve(names("Erika", "Mustermann"), "candidate")).toEqual({ resolved: false, errorCode: "personalnummer_name_match_unconfirmed" });
  });

  test("an unreadable applicant name source fails closed", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: null })));
    const loader = vi.fn(async () => {
      throw new Error("db down");
    });
    expect(await resolve(loader)).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
  });

  test("a conflicting Personalnummer is never overridden by a matching name", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: 111111111 })));
    const loader = names("Erika", "Mustermann");
    expect(await resolve(loader)).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
    expect(loader).not.toHaveBeenCalled();
  });

  test("two employees with identical names: the other person's Personalnummer is a conflict, not a name match", async () => {
    // The stored link points at the namesake who has a different Personalnummer.
    mockGet.mockResolvedValueOnce(ok(live({ id: 111, externalPayrollEmployeeNumber: 300009999 })));
    expect(await resolve(names("Erika", "Mustermann"))).toEqual({ resolved: false, errorCode: "personalnummer_mismatch" });
    // Only the stored id is ever read: no search, no first-name-match pick.
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("the candidate-to-employee fallback still needs a conclusive Personalnummer; names never move the link", async () => {
    mockGet.mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok(live({ externalPayrollEmployeeNumber: null })));
    const loader = names("Erika", "Mustermann");
    expect(await resolve(loader, "candidate")).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
    expect(loader).not.toHaveBeenCalled();
  });

  test("the candidate-to-employee fallback still resolves on a matching Personalnummer", async () => {
    mockGet.mockResolvedValueOnce(notFound).mockResolvedValueOnce(ok(live()));
    expect(await resolve(undefined, "candidate")).toEqual({ ...RESOLVED, changed: true });
  });

  test("unrelated employee fields missing or malformed do not block a matching Personalnummer", async () => {
    mockGet.mockResolvedValueOnce(
      ok({ id: 987654321, externalPayrollEmployeeNumber: 300006125, firstName: 42, lastName: { x: 1 }, email: 5, dateOfBirth: "not-a-date", maritalStatus: "???", address: null }),
    );
    expect(await resolve(names("Erika", "Mustermann"))).toEqual(RESOLVED);
  });

  test("unrelated fields missing entirely still resolve on a matching Personalnummer", async () => {
    mockGet.mockResolvedValueOnce(ok({ id: 987654321, externalPayrollEmployeeNumber: 300006125 }));
    expect(await resolve()).toEqual(RESOLVED);
  });

  test("a malformed name with a missing Personalnummer is just no name signal (blocked as unverified)", async () => {
    mockGet.mockResolvedValueOnce(ok({ id: 987654321, firstName: 42, lastName: "Mustermann" }));
    expect(await resolve(names("Erika", "Mustermann"))).toEqual({ resolved: false, errorCode: "personalnummer_unverified" });
  });

  test("candidate_id source: a mismatching id is a conflict, never name-assisted", async () => {
    mockGet.mockResolvedValueOnce(ok(live({ id: 5 })));
    const loader = names("Erika", "Mustermann");
    expect(await resolvePersonalnummerIdentityCore("999", "employee", "5", "candidate_id", loader)).toEqual({
      resolved: false,
      errorCode: "personalnummer_mismatch",
    });
    expect(loader).not.toHaveBeenCalled();
  });
});

describe("Office result for an inconclusive identity", () => {
  test.each(["personalnummer_unverified", "personalnummer_name_match_unconfirmed"] as const)(
    "%s is an actionable identity-review error, not a generic failure",
    (errorCode) => {
      const result = mapDocumentsOnlyOutcome({ status: "failed", errorCode });
      expect(result).toMatchObject({ success: false, code: "identity_reconciliation_required", nextAction: "manual_review", failedStage: "identity" });
    },
  );
});
