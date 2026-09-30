import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { exportApplicantToZvoove } from "@/lib/zvoove/outbound/export-service";
import { acquireExportClaim, finalizeExportAttempt } from "@/lib/zvoove/outbound/export-claim-rpc";
import { fetchPpExportFields } from "@/lib/zvoove/outbound/pp-fields";
import { resolvePersonalnummerIdentity } from "@/lib/zvoove/outbound/personalnummer-identity-resolver";
import { getZvooveCandidateFull } from "@/lib/zvoove/outbound/full-fetch";
import { mapCandidateToUpdateRequest } from "@/lib/zvoove/outbound/candidate-mapping";
import { mapEmployeeToUpdateRequest } from "@/lib/zvoove/outbound/employee-mapping";
import { zvoovePut } from "@/lib/zvoove/http-client";
import { runDocumentExportPhase } from "@/lib/zvoove/outbound/document-export-service";
import { exportSocialSecurityNumber } from "@/lib/zvoove/outbound/social-insurance-export";

// Ticket P1-A3 — how the Sozialversicherungsnummer phase participates in
// the export orchestration. The phase itself is covered by
// social-insurance-export.test.ts; here only its outcome is stubbed
// (canonicalSocialSecurityNumber stays real).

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
vi.mock("@/lib/zvoove/http-client", () => ({ zvoovePut: vi.fn(), zvooveGet: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/document-export-service", () => ({ runDocumentExportPhase: vi.fn() }));
vi.mock("@/lib/zvoove/outbound/social-insurance-export", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/zvoove/outbound/social-insurance-export")>()),
  exportSocialSecurityNumber: vi.fn(),
}));

const mockAcquire = vi.mocked(acquireExportClaim);
const mockFinalize = vi.mocked(finalizeExportAttempt);
const mockFetchPp = vi.mocked(fetchPpExportFields);
const mockResolve = vi.mocked(resolvePersonalnummerIdentity);
const mockGetCandidate = vi.mocked(getZvooveCandidateFull);
const mockMapCandidate = vi.mocked(mapCandidateToUpdateRequest);
const mockMapEmployee = vi.mocked(mapEmployeeToUpdateRequest);
const mockPut = vi.mocked(zvoovePut);
const mockDocumentPhase = vi.mocked(runDocumentExportPhase);
const mockSocialInsurance = vi.mocked(exportSocialSecurityNumber);

// Synthetic, checksum-valid test value — never real data.
const PP_NUMBER = "65170839J003";

const CLAIM = {
  claimToken: "11111111-1111-1111-1111-111111111111",
  attemptId: "22222222-2222-2222-2222-222222222222",
  applicantId: "33333333-3333-3333-3333-333333333333",
  personalnummer: "300006125",
  resourceType: "candidate" as const,
  zvooveResourceId: "300006125",
  zvooveOfficeId: 100,
  branch: "Mannheim",
  personalnummerSource: "candidate_id" as const,
};

const PP_FIELDS = {
  dateOfBirth: null,
  placeOfBirth: null,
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
  gender: null,
  maritalStatus: null,
  socialSecurityNumber: " 65170839 j003 ",
};

const CANDIDATE_FIXTURE = { id: 300006125, officeId: 100, firstName: "Jasin", lastName: "Beispiel", email: "" };

beforeEach(() => {
  vi.clearAllMocks();
  mockAcquire.mockResolvedValue({ outcome: "acquired", claim: CLAIM });
  mockFetchPp.mockResolvedValue(PP_FIELDS);
  mockResolve.mockResolvedValue({
    resolved: true,
    resourceType: "candidate",
    resourceId: "300006125",
    changed: false,
    candidate: CANDIDATE_FIXTURE as never,
  });
  mockMapCandidate.mockReturnValue({ success: true, request: {} as never, current: {} });
  mockFinalize.mockResolvedValue({ finalized: true });
  mockDocumentPhase.mockResolvedValue({ outcome: "clear" });
});

function arrangeMainPutRequired() {
  mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid" });
  mockPut.mockResolvedValue({ success: true, data: null });
  mockGetCandidate.mockResolvedValue({ success: true, candidate: { ...CANDIDATE_FIXTURE, email: "new@example.invalid" } as never });
}

describe("exportApplicantToZvoove — Sozialversicherungsnummer phase", () => {
  test("PP value absent -> phase is a no-op and the export behaves exactly as before", async () => {
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, socialSecurityNumber: null });
    mockSocialInsurance.mockResolvedValue({ outcome: "not_applicable" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockSocialInsurance).toHaveBeenCalledWith("candidate", "300006125", null);
    expect(result).toEqual({ status: "already_current", finalizeFailed: false });
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "already_current", attemptedFields: [] }));
    expect(mockDocumentPhase).toHaveBeenCalledTimes(1);
  });

  test("the normalized PP value is passed to the phase for the RESOLVED resource", async () => {
    mockResolve.mockResolvedValue({
      resolved: true,
      resourceType: "employee",
      resourceId: "400000009",
      changed: false,
      employee: { id: 400000009 } as never,
    });
    mockMapEmployee.mockReturnValue({ success: true, request: {} as never, current: {} });
    mockSocialInsurance.mockResolvedValue({ outcome: "already_current" });

    await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(mockSocialInsurance).toHaveBeenCalledWith("employee", "400000009", PP_NUMBER);
  });

  test("main already current + number already current -> already_current, documents still run", async () => {
    mockSocialInsurance.mockResolvedValue({ outcome: "already_current" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "already_current", finalizeFailed: false });
    expect(mockDocumentPhase).toHaveBeenCalledTimes(1);
  });

  test("main already current + number updated -> success with socialSecurityNumber attempted", async () => {
    mockSocialInsurance.mockResolvedValue({ outcome: "updated" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "success", attemptedFields: ["socialSecurityNumber"], finalizeFailed: false });
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ status: "success", attemptedFields: ["socialSecurityNumber"] }));
    expect(mockDocumentPhase).toHaveBeenCalledTimes(1);
  });

  test("main PUT + number updated -> success listing both", async () => {
    arrangeMainPutRequired();
    mockSocialInsurance.mockResolvedValue({ outcome: "updated" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "success", attemptedFields: ["email", "socialSecurityNumber"], finalizeFailed: false });
  });

  test("main PUT succeeded but number blocked -> failed (never success), documents not run", async () => {
    arrangeMainPutRequired();
    mockSocialInsurance.mockResolvedValue({ outcome: "failed", errorCode: "zvoove_social_insurance_update_blocked", writeAttempted: false });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_social_insurance_update_blocked", finalizeFailed: false });
    expect(mockFinalize).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorCode: "zvoove_social_insurance_update_blocked", attemptedFields: ["email"] }),
    );
    expect(mockDocumentPhase).not.toHaveBeenCalled();
  });

  test("social-insurance PUT failure -> failed zvoove_write_failed with socialSecurityNumber attempted", async () => {
    mockSocialInsurance.mockResolvedValue({ outcome: "failed", errorCode: "zvoove_write_failed", writeAttempted: true });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_write_failed", finalizeFailed: false });
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ attemptedFields: ["socialSecurityNumber"] }));
    expect(mockDocumentPhase).not.toHaveBeenCalled();
  });

  test("social-insurance GET failure -> failed zvoove_read_failed, nothing attempted", async () => {
    mockSocialInsurance.mockResolvedValue({ outcome: "failed", errorCode: "zvoove_read_failed", writeAttempted: false });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_read_failed", finalizeFailed: false });
    expect(mockFinalize).toHaveBeenCalledWith(expect.objectContaining({ attemptedFields: [] }));
  });

  test("verification mismatch -> verification_failed, never success", async () => {
    mockSocialInsurance.mockResolvedValue({ outcome: "verification_mismatch" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "verification_failed", attemptedFields: ["socialSecurityNumber"], finalizeFailed: false });
    expect(mockDocumentPhase).not.toHaveBeenCalled();
  });

  test("a failed main structured phase never reaches the social-insurance phase", async () => {
    arrangeMainPutRequired();
    mockPut.mockResolvedValue({ success: false, error: { code: "server_error" } });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toMatchObject({ status: "failed", errorCode: "zvoove_write_failed" });
    expect(mockSocialInsurance).not.toHaveBeenCalled();
  });

  test("checksum-invalid PP value fails closed before ANY write", async () => {
    arrangeMainPutRequired();
    mockFetchPp.mockResolvedValue({ ...PP_FIELDS, email: "new@example.invalid", socialSecurityNumber: "65170839J004" });

    const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

    expect(result).toEqual({ status: "failed", errorCode: "zvoove_validation_failed", finalizeFailed: false });
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockSocialInsurance).not.toHaveBeenCalled();
  });

  test("the number never reaches finalize or the returned outcome", async () => {
    for (const outcome of [
      { outcome: "updated" as const },
      { outcome: "verification_mismatch" as const },
      { outcome: "failed" as const, errorCode: "zvoove_write_failed" as const, writeAttempted: true },
    ]) {
      vi.clearAllMocks();
      mockAcquire.mockResolvedValue({ outcome: "acquired", claim: CLAIM });
      mockFetchPp.mockResolvedValue(PP_FIELDS);
      mockFinalize.mockResolvedValue({ finalized: true });
      mockDocumentPhase.mockResolvedValue({ outcome: "clear" });
      mockSocialInsurance.mockResolvedValue(outcome);

      const result = await exportApplicantToZvoove("app-1", "Mannheim", "office-user-1");

      expect(JSON.stringify(result)).not.toContain(PP_NUMBER);
      expect(JSON.stringify(mockFinalize.mock.calls)).not.toContain(PP_NUMBER);
    }
  });
});
