import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { exportApplicantToZvoove } from "@/lib/zvoove/outbound/export-service";
import { acquireExportClaim, reconcileExportLink, finalizeExportAttempt } from "@/lib/zvoove/outbound/export-claim-rpc";
import { fetchPpExportFields } from "@/lib/zvoove/outbound/pp-fields";
import { resolvePersonalnummerIdentity } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { getZvooveCandidateFull, getZvooveEmployeeFull } from "@/lib/zvoove/outbound/full-fetch";
import { mapCandidateToUpdateRequest } from "@/lib/zvoove/outbound/candidate-mapping";
import { mapEmployeeToUpdateRequest } from "@/lib/zvoove/outbound/employee-mapping";
import { zvoovePut } from "@/lib/zvoove/http-client";
import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { EXPORT_FIELD_NAMES, type ExportErrorCode } from "@/lib/zvoove/outbound/errors";
import { registerIdentityReadFailure, buildIdentityReadDiagnostic } from "@/lib/zvoove/outbound/identity-read-diagnostic";

vi.mock("@/lib/zvoove/outbound/export-claim-rpc", () => ({
  acquireExportClaim: vi.fn(),
  reconcileExportLink: vi.fn(),
  finalizeExportAttempt: vi.fn(),
}));
vi.mock("@/lib/zvoove/outbound/pp-fields", () => ({ fetchPpExportFields: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/personalnummer-identity-resolver", () => ({ resolvePersonalnummerIdentity: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/full-fetch", () => ({ getZvooveCandidateFull: vi.fn(), getZvooveEmployeeFull: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/candidate-mapping", () => ({ mapCandidateToUpdateRequest: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/employee-mapping", () => ({ mapEmployeeToUpdateRequest: vi.fn() }));
vi.mock("@/lib/zvoove/http-client", () => ({ zvoovePut: vi.fn() }));
// Ticket T11: the document-export phase is exercised by its own
// dedicated test file (document-export-service.test.ts) and by
// export-service.test.ts's own "document phase integration" describe
// block below — every other pre-existing test in this file cares only
// about the structured phase, so the document phase defaults to "clear"
// (nothing to export / nothing pending) here.
vi.mock("@/lib/zvoove/outbound/document-export-service", () => ({ runDocumentExportPhase: vi.fn() }));

const mockAcquire = vi.mocked(acquireExportClaim);
const mockReconcile = vi.mocked(reconcileExportLink);
const mockFinalize = vi.mocked(finalizeExportAttempt);
const mockFetchPp = vi.mocked(fetchPpExportFields);
const mockResolve = vi.mocked(resolvePersonalnummerIdentity);
const mockGetCandidate = vi.mocked(getZvooveCandidateFull);
const mockGetEmployee = vi.mocked(getZvooveEmployeeFull);
const mockMapCandidate = vi.mocked(mapCandidateToUpdateRequest);
const mockMapEmployee = vi.mocked(mapEmployeeToUpdateRequest);
const mockPut = vi.mocked(zvoovePut);
const mockDocumentPhase = vi.mocked(runDocumentExportPhase);

const CLAIM = {
  claimToken: "11111111-1111-1111-1111-111111111111",
  attemptId: "22222222-2222-2222-2222-222222222222",
  applicantId: "33333333-3333-3333-3333-333333333333",
  personalnummer: "300006125",
  resourceType: "candidate" as const,
  zvooveResourceId: "300006125",
  zvooveOfficeId: 100,
  branch: "Mannheim",
  personalnummerSource: "external_payroll_employee_number" as const,
};

const PP_FIELDS = {
  dateOfBirth: null,
  placeOfBirth: null,
  // Blank by default so buildCanonicalTargets (run for real in these
  // orchestration tests) produces zero targets unless a test explicitly
  // overrides a field — matching the "already_current" tests' intent.
  email: "",
  contactPhone: null,
  street: null,
  houseNumber: null,
  addressAddition: null,
  postalCode: null,
  city: null,
  country: null,
  iban: null,
  workPermitValidUntil: null,
  countryOfBirth: null,
  nationality: null,
  salutation: null,
  gender: null,
  maritalStatus: null,
};

const CANDIDATE_FIXTURE = { id: 300006125, officeId: 100, firstName: "Jasin", lastName: "Beispiel", externalPayrollEmployeeNumber: 300006125 };

function resolvedUnchanged() {
  return { resolved: true as const, resourceType: "candidate" as const, resourceId: "300006125", changed: false, candidate: CANDIDATE_FIXTURE as never };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAcquire.mockResolvedValue({ outcome: "acquired", claim: CLAIM });
  mockFetchPp.mockResolvedValue(PP_FIELDS);
  mockResolve.mockResolvedValue(resolvedUnchanged());
  mockFinalize.mockResolvedValue({ finalized: true });
  mockDocumentPhase.mockResolvedValue({ outcome: "clear", states: [], newlyExportedCount: 0 });
});

describe("exportApplicantToZvoove — claim acquisition gate", () => {
  test("concurrent claim never reaches PP-field reads or any Zvoove call", async () => {
    mockAcquire.mockResolvedValue({ outcome: "concurrent_export" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "concurrent_export" });
    expect(mockFetchPp).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
  });

  test("a denied claim (branch/eligibility/missing link) never reaches PP-field reads", async () => {
    mockAcquire.mockResolvedValue({ outcome: "denied", errorCode: "applicant_not_exportable" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "claim_denied", errorCode: "applicant_not_exportable" });
    expect(mockFetchPp).not.toHaveBeenCalled();
    expect(mockFinalize).not.toHaveBeenCalled();
  });
});

describe("exportApplicantToZvoove — identity resolution", () => {
  test("the claim's personalnummerSource is forwarded to resolvePersonalnummerIdentity unchanged", async () => {
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockResolve).toHaveBeenCalledWith(
      CLAIM.personalnummer,
      CLAIM.resourceType,
      CLAIM.zvooveResourceId,
      CLAIM.personalnummerSource,
    );
  });

  test("unchanged identity proceeds without calling reconcile", async () => {
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    // targets empty (blank PP fields) + current empty -> already current
    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("already_current");
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("confirmed candidate->employee transition reconciles before mapping", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: true,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel" } as never,
    });
    mockReconcile.mockResolvedValue({ reconciled: true });
    mockMapEmployee.mockReturnValue({ success: true, request: {} as never, current: {} });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockReconcile).toHaveBeenCalledWith(CLAIM.applicantId, CLAIM.claimToken, "employee", "400000009");
    expect(result.status).toBe("already_current");
    expect(mockMapEmployee).toHaveBeenCalled();
    expect(mockMapCandidate).not.toHaveBeenCalled();
  });

  test("ambiguous/failed resolution never reaches a PUT and finalizes with the resolver's own error code", async () => {
    mockResolve.mockResolvedValue({ resolved: false, errorCode: "zvoove_identity_reconciliation_required" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_identity_reconciliation_required", finalizeFailed: false });
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockFinalize).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorCode: "zvoove_identity_reconciliation_required", attemptedFields: [] }),
    );
  });

  test("reconciliation RPC failure never reaches a PUT", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: true,
      employee: {} as never,
    });
    mockReconcile.mockResolvedValue({ reconciled: false });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_link_reconciliation_failed", finalizeFailed: false });
    expect(mockPut).not.toHaveBeenCalled();
  });
});

describe("exportApplicantToZvoove — mapping / write / verification", () => {
  test("mapping failure finalizes failed without a PUT", async () => {
    mockMapCandidate.mockReturnValue({ success: false, errorCode: "zvoove_validation_failed" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_validation_failed", finalizeFailed: false });
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("PUT-required path performs exactly one PUT and one verification GET, then finalizes success", async () => {
    mockMapCandidate.mockReturnValue({ success: true, request: { email: "new@example.invalid" } as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, email: "new@example.invalid" } as never });
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockGetCandidate).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.attemptedFields).toEqual(["email"]);
    }
  });

  test("already_current path performs no PUT and no verification GET", async () => {
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("already_current");
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockGetCandidate).not.toHaveBeenCalled();
  });

  test("PUT failure finalizes failed with zvoove_write_failed", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: false, error: { code: "server_error" } });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_write_failed", finalizeFailed: false });
    expect(mockGetCandidate).not.toHaveBeenCalled();
  });

  test("verification GET failure finalizes failed with zvoove_verification_failed, not silently success", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: false, error: { code: "timeout" } });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_verification_failed", finalizeFailed: false });
  });

  test("verification mismatch finalizes verification_failed, distinct from failed", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    // Verification GET returns the OLD email — PUT apparently didn't take.
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, email: "old@example.invalid" } as never });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("verification_failed");
  });
});

describe("exportApplicantToZvoove — finalization discipline", () => {
  test("every normal post-claim outcome finalizes exactly once", async () => {
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");
    expect(mockFinalize).toHaveBeenCalledTimes(1);
  });

  test("attempted_fields passed to finalize only ever contains the fixed vocabulary", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid", iban: "DE89370400440532013000" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: { ...CANDIDATE_FIXTURE, email: "new@example.invalid", iban: "DE89370400440532013000" } as never,
    });

    await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    const call = mockFinalize.mock.calls[0][0];
    for (const field of call.attemptedFields ?? []) {
      expect(EXPORT_FIELD_NAMES).toContain(field);
    }
  });

  test("error codes passed to finalize are always from the closed vocabulary", async () => {
    mockMapCandidate.mockReturnValue({ success: false, errorCode: "invalid_iban" as ExportErrorCode });
    await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    const call = mockFinalize.mock.calls[0][0];
    expect(call.errorCode).toBe("invalid_iban");
  });

  test("finalize failure after a successful PUT: no second PUT, outcome explicitly marked unfinalized", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, email: "new@example.invalid" } as never });
    mockFinalize.mockResolvedValue({ finalized: false });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.finalizeFailed).toBe(true);
    }
  });

  test("an unexpected exception mid-flow still finalizes exactly once as failed", async () => {
    mockFetchPp.mockRejectedValue(new Error("boom"));

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "unexpected_error", finalizeFailed: false });
    expect(mockFinalize).toHaveBeenCalledTimes(1);
  });
});

describe("exportApplicantToZvoove — employee workPermitDate scoping", () => {
  test("workPermitDate is never attempted or compared for an employee export, even if PP has a value", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: false,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel" } as never,
    });
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, workPermitValidUntil: "2030-01-01" });
    mockMapEmployee.mockReturnValue({ success: true, request: {} as never, current: {} });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    // No other PP field is set, so despite workPermitValidUntil being
    // present, the employee export must still be already_current — if
    // workPermitDate were not correctly scoped out, this would
    // incorrectly force a PUT.
    expect(result.status).toBe("already_current");
    expect(mockGetEmployee).not.toHaveBeenCalled();
  });
});

describe("exportApplicantToZvoove — Ticket T11 document phase integration", () => {
  beforeEach(() => {
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
  });

  test("document phase is never run when the structured phase itself fails", async () => {
    mockMapCandidate.mockReturnValue({ success: false, errorCode: "zvoove_validation_failed" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("failed");
    expect(mockDocumentPhase).not.toHaveBeenCalled();
  });

  test("a clear document phase after already_current still finalizes already_current", async () => {
    mockDocumentPhase.mockResolvedValue({ outcome: "clear", states: [], newlyExportedCount: 0 });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("already_current");
    expect(mockDocumentPhase).toHaveBeenCalledWith(
      expect.objectContaining({
        claimToken: CLAIM.claimToken,
        applicantId: CLAIM.applicantId,
        officeBranch: CLAIM.branch,
        resolvedResourceType: "candidate",
        resolvedResourceId: CLAIM.zvooveResourceId,
      }),
    );
  });

  test("document issues after a structured already_current finalize as partial_success, never already_current", async () => {
    mockDocumentPhase.mockResolvedValue({
      outcome: "issues",
      issues: [{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }],
      states: [{ documentId: "doc-1", state: "reconciliation_required" }],
      newlyExportedCount: 0,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("partial_success");
    if (result.status === "partial_success") {
      expect(result.documentIssues).toEqual([{ documentType: "infection_protection_instruction", outcome: "reconciliation_required" }]);
    }
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "partial_success" }));
  });

  test("a full export acquires a full-scope claim and, when documents are outstanding, still asks to finalize partial_success (which moves the workflow to exported)", async () => {
    mockDocumentPhase.mockResolvedValue({
      outcome: "issues",
      issues: [{ documentType: "residence_permit", outcome: "failed" }],
      states: [{ documentId: "doc-2", state: "failed" }],
      newlyExportedCount: 0,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockAcquire).toHaveBeenCalledWith("app-1", "Mannheim", "office-user-1");
    expect(result).toMatchObject({ status: "partial_success", documentStates: [{ documentId: "doc-2", state: "failed" }] });
  });

  test("a phase_error (documents could not even be read) also finalizes partial_success, never a silent success", async () => {
    mockDocumentPhase.mockResolvedValue({ outcome: "phase_error" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("partial_success");
    if (result.status === "partial_success") {
      expect(result.documentIssues).toEqual([]);
    }
  });

  test("document issues after a structured success (PUT path) finalize as partial_success", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, email: "new@example.invalid" } as never });
    mockDocumentPhase.mockResolvedValue({
      outcome: "issues",
      issues: [{ documentType: "infection_protection_instruction", outcome: "failed" }],
      states: [{ documentId: "doc-1", state: "failed" }],
      newlyExportedCount: 0,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("partial_success");
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  test("document phase runs for an employee-resolved export too, with the resolved employee id", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: false,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel" } as never,
    });
    mockMapEmployee.mockReturnValue({ success: true, request: {} as never, current: {} });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("already_current");
    expect(mockDocumentPhase).toHaveBeenCalledWith(expect.objectContaining({ resolvedResourceType: "employee", resolvedResourceId: "400000009" }));
  });
});

describe("exportApplicantToZvoove — personal fields (P0-A1)", () => {
  const PP_PERSONAL = {
    ...PP_FIELDS,
    countryOfBirth: "Deutschland",
    nationality: "Deutschland",
    gender: "Männlich",
    maritalStatus: "Ledig",
  };
  const VERIFIED_PERSONAL = { birthCountryCode: "DE", citizenshipCountryCode: "DE", gender: "Male", maritalStatus: "NotMarried" };

  test("post-write read-back verifies all four fields and reports them as attempted", async () => {
    mockFetchPp.mockResolvedValue(PP_PERSONAL);
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: { gender: "Indefinite" } });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, ...VERIFIED_PERSONAL } as never });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.attemptedFields).toEqual(["birthCountryCode", "citizenshipCountryCode", "gender", "maritalStatus"]);
    }
  });

  test.each([
    ["birthCountryCode", { birthCountryCode: null }],
    ["citizenshipCountryCode", { citizenshipCountryCode: "AT" }],
    ["gender", { gender: "Indefinite" }],
    ["maritalStatus", { maritalStatus: null }],
  ])("a read-back mismatch on %s finalizes verification_failed", async (_field, override) => {
    mockFetchPp.mockResolvedValue(PP_PERSONAL);
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, ...VERIFIED_PERSONAL, ...override } as never });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("verification_failed");
  });

  test("equal current values are already_current — no PUT", async () => {
    mockFetchPp.mockResolvedValue(PP_PERSONAL);
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: VERIFIED_PERSONAL });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("already_current");
    expect(mockPut).not.toHaveBeenCalled();
  });

  test("Keine Angabe / Geschieden are never attempted and never force a PUT", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, gender: "Keine Angabe", maritalStatus: "Geschieden", email: "new@example.invalid" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: { gender: "Indefinite", maritalStatus: "Married" } });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: { ...CANDIDATE_FIXTURE, email: "new@example.invalid", gender: "Indefinite", maritalStatus: "Married" } as never,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("success");
    if (result.status === "success") expect(result.attemptedFields).toEqual(["email"]);
  });

  const UNREPRESENTABLE = ["Åland", "Cookinseln", "Sudan", "Südsudan", "São Tomé und Príncipe", "Taiwan", "Kosovo"];
  const UNSUPPORTED_CASES = (["countryOfBirth", "nationality"] as const).flatMap((field) =>
    UNREPRESENTABLE.map((country) => [field, country] as const),
  );

  test.each(UNSUPPORTED_CASES)(
    "%s = %s fails the whole export closed before any Zvoove call, write or document phase",
    async (field, country) => {
      mockFetchPp.mockResolvedValue({ ...PP_PERSONAL, [field]: country });

      const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

      expect(result).toEqual({ status: "failed", errorCode: "invalid_country_mapping", finalizeFailed: false });
      expect(mockResolve).not.toHaveBeenCalled();
      expect(mockMapCandidate).not.toHaveBeenCalled();
      expect(mockPut).not.toHaveBeenCalled();
      expect(mockDocumentPhase).not.toHaveBeenCalled();
      // 'failed' never reaches zvoove_export_finalize_attempt's exported transition.
      expect(mockFinalize).toHaveBeenCalledTimes(1);
      expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "invalid_country_mapping" }));
    },
  );

  test("employee export overlays and verifies the four fields too", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: false,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel" } as never,
    });
    mockFetchPp.mockResolvedValue(PP_PERSONAL);
    mockMapEmployee.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetEmployee.mockResolvedValue({
      success: true,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel", ...VERIFIED_PERSONAL } as never,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.attemptedFields).toEqual(["birthCountryCode", "citizenshipCountryCode", "gender", "maritalStatus"]);
    }
  });

  test("employee read-back mismatch on a personal field finalizes verification_failed", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: false,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel" } as never,
    });
    mockFetchPp.mockResolvedValue(PP_PERSONAL);
    mockMapEmployee.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetEmployee.mockResolvedValue({
      success: true,
      employee: { id: 400000009, officeId: 100, firstName: "Jasin", lastName: "Beispiel", ...VERIFIED_PERSONAL, gender: "Indefinite" } as never,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("verification_failed");
  });
});

describe("exportApplicantToZvoove — birthDate verification (unchanged behavior)", () => {
  test("a written birthDate that reads back equal finalizes success", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, dateOfBirth: "2000-08-05" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, birthDate: "2000-08-05" } as never });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("success");
    if (result.status === "success") expect(result.attemptedFields).toEqual(["birthDate"]);
  });

  test("a birthDate read-back mismatch finalizes verification_failed", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, dateOfBirth: "2000-08-05" });
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, birthDate: "2000-05-08" } as never });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result.status).toBe("verification_failed");
  });
});

describe("exportApplicantToZvoove — production-shaped regression (candidate 100007164)", () => {
  test("stale Zvoove personal fields force one PUT; the read-back confirms DE/DE/Male/NotMarried", async () => {
    mockFetchPp.mockResolvedValue({
      ...PP_FIELDS,
      dateOfBirth: "2000-08-05",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      gender: "Männlich",
      maritalStatus: "Ledig",
    });
    // Zvoove before the fix: birthDate already correct, the rest unset/default.
    mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: { birthDate: "2000-08-05", gender: "Indefinite" } });
    mockPut.mockResolvedValue({ success: true, data: {} });
    mockGetCandidate.mockResolvedValue({
      success: true,
      candidate: {
        ...CANDIDATE_FIXTURE,
        birthDate: "2000-08-05",
        birthCountryCode: "DE",
        citizenshipCountryCode: "DE",
        gender: "Male",
        maritalStatus: "NotMarried",
      } as never,
    });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockMapCandidate).toHaveBeenCalledWith(
      expect.anything(),
      {
        birthDate: "2000-08-05",
        birthCountryCode: "DE",
        citizenshipCountryCode: "DE",
        gender: "Male",
        maritalStatus: "NotMarried",
      },
    );
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.attemptedFields).toEqual(["birthDate", "birthCountryCode", "citizenshipCountryCode", "gender", "maritalStatus"]);
    }
  });
});

describe("identity read failure diagnostics (caller boundary)", () => {
  test("logs one zvoove_identity_read_failed event with the attempt id; the outcome is unchanged", async () => {
    const attemptId = "44444444-4444-4444-4444-444444444444";
    mockAcquire.mockResolvedValue({ outcome: "acquired", claim: { ...CLAIM, attemptId } });
    const failure = { resolved: false as const, errorCode: "zvoove_read_failed" as const };
    registerIdentityReadFailure(failure, buildIdentityReadDiagnostic("candidate_get", "primary", { code: "server_error", status: 500 }));
    mockResolve.mockResolvedValue(failure as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

      const events = errorSpy.mock.calls.filter((c) => c[0] === "zvoove_identity_read_failed");
      expect(events).toHaveLength(1);
      expect(events[0][1]).toEqual({
        operation: "candidate_get",
        stage: "primary",
        code: "server_error",
        httpStatus: 500,
        timedOut: false,
        networkError: false,
        responseFailure: null,
        durationMs: null,
        timeoutMs: null,
        retryAfterSec: null,
        traceId: null,
        schemaIssues: [],
        correlationId: attemptId,
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(CLAIM.claimToken);
      expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorCode: "zvoove_read_failed" }));
      expect(result).toEqual({ status: "failed", errorCode: "zvoove_read_failed", finalizeFailed: false });
      expect(mockPut).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
