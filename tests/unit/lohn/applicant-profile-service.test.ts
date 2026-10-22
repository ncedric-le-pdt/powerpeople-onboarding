import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

const { rpcMock, fromMock } = vi.hoisted(() => ({ rpcMock: vi.fn(), fromMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, from: fromMock }),
}));

import { getLohnApplicantProfile } from "@/lib/lohn/applicant-profile-service";

const USER = "11111111-1111-4111-8111-111111111111";
const APPLICANT = "22222222-2222-4222-8222-222222222222";
const TAX_ID = "12345678903";
const SSN = "12010180A123";

const FULL_ROW = {
  applicant_id: APPLICANT,
  is_eu_citizen: false,
  residence_permit_valid_until: "2030-01-01",
  work_permit_valid_until: "2029-06-30",
  current_status: "employed",
  other_current_status: null,
  apprenticeship_company_name: null,
  current_employer_name: "Werk GmbH",
  current_employment_type: "part_time",
  desired_start_date: "2026-11-01",
  has_secondary_employment: true,
  secondary_employment_confirmed_at: "2026-11-05T09:00:00+00:00",
  secondary_employment_type: "other",
  secondary_employment_other: "Nachhilfe",
  secondary_employer_name: "Nachhilfe-Institut GmbH",
  had_temp_agency_employment_18m: true,
  prior_agency_employer_name: "ZA AG",
  prior_agency_from: "2025-01-01",
  prior_agency_to: "2025-03-31",
  prior_agency_client_name: "Kunde GmbH",
  had_short_term_employment_this_year: true,
  short_term_employment_days: 11,
  short_term_employment_year: 2026,
  tax_id: TAX_ID,
  tax_id_provided_to_other_employer: false,
  social_security_number: SSN,
  insurance_type: "gesetzlich",
  insurance_status: "self",
  provider_name: "AOK",
};

const NULL_ROW = Object.fromEntries(
  Object.keys(FULL_ROW).map((key) => [key, key === "applicant_id" ? APPLICANT : null]),
);

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  rpcMock.mockReset();
  fromMock.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("getLohnApplicantProfile", () => {
  test("calls lohn_get_applicant_profile with exactly the Lohn user id and applicant id (never a branch, never a table read)", async () => {
    rpcMock.mockResolvedValueOnce({ data: [FULL_ROW], error: null });
    await getLohnApplicantProfile(USER, APPLICANT);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith("lohn_get_applicant_profile", {
      p_lohn_user_id: USER,
      p_applicant_id: APPLICANT,
    });
    expect(fromMock).not.toHaveBeenCalled();
  });

  test("maps every RPC field to camelCase; Steuer-ID and SV-Nr stay full", async () => {
    rpcMock.mockResolvedValueOnce({ data: [FULL_ROW], error: null });
    expect(await getLohnApplicantProfile(USER, APPLICANT)).toEqual({
      status: "found",
      profile: {
        applicantId: APPLICANT,
        isEuCitizen: false,
        residencePermitValidUntil: "2030-01-01",
        workPermitValidUntil: "2029-06-30",
        currentStatus: "employed",
        otherCurrentStatus: null,
        apprenticeshipCompanyName: null,
        currentEmployerName: "Werk GmbH",
        currentEmploymentType: "part_time",
        desiredStartDate: "2026-11-01",
        hasSecondaryEmployment: true,
        secondaryEmploymentConfirmedAt: "2026-11-05T09:00:00+00:00",
        secondaryEmploymentType: "other",
        secondaryEmploymentOther: "Nachhilfe",
        secondaryEmployerName: "Nachhilfe-Institut GmbH",
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "ZA AG",
        priorAgencyFrom: "2025-01-01",
        priorAgencyTo: "2025-03-31",
        priorAgencyClientName: "Kunde GmbH",
        hadShortTermEmploymentThisYear: true,
        shortTermEmploymentDays: 11,
        shortTermEmploymentYear: 2026,
        taxId: TAX_ID,
        taxIdProvidedToOtherEmployer: false,
        socialSecurityNumber: SSN,
        insuranceType: "gesetzlich",
        insuranceStatus: "self",
        providerName: "AOK",
      },
    });
  });

  test("a historical all-NULL profile stays NULL (no false, no 0, no current year)", async () => {
    rpcMock.mockResolvedValueOnce({ data: [NULL_ROW], error: null });
    const result = await getLohnApplicantProfile(USER, APPLICANT);
    expect(result.status).toBe("found");
    if (result.status !== "found") return;
    const { applicantId, ...rest } = result.profile;
    expect(applicantId).toBe(APPLICANT);
    expect(Object.keys(rest)).toHaveLength(28);
    for (const [key, value] of Object.entries(rest)) {
      expect(value, key).toBeNull();
    }
  });

  test("P0002 (missing, other branch, not a work item) is not_found", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0002", message: "applicant not found" } });
    expect(await getLohnApplicantProfile(USER, APPLICANT)).toEqual({ status: "not_found" });
  });

  test("an empty result is not_found, never a fabricated profile", async () => {
    rpcMock.mockResolvedValueOnce({ data: [], error: null });
    expect(await getLohnApplicantProfile(USER, APPLICANT)).toEqual({ status: "not_found" });
  });

  test("42501 and unexpected errors throw and log only the error code", async () => {
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "not a lohn user" } });
    await expect(getLohnApplicantProfile(USER, APPLICANT)).rejects.toThrow();
    rpcMock.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(getLohnApplicantProfile(USER, APPLICANT)).rejects.toThrow();
    expect(errorSpy).toHaveBeenCalledWith("Failed to load lohn applicant profile", { code: "42501" });
    expect(errorSpy).toHaveBeenCalledWith("Failed to load lohn applicant profile", { code: "UNKNOWN" });
  });

  test("never logs a profile value", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    rpcMock.mockResolvedValueOnce({ data: [FULL_ROW], error: null });
    await getLohnApplicantProfile(USER, APPLICANT);
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "XX000", message: `bad ${TAX_ID} ${SSN}` } });
    await expect(getLohnApplicantProfile(USER, APPLICANT)).rejects.toThrow();

    const logged = JSON.stringify([errorSpy, logSpy, warnSpy, infoSpy].flatMap((spy) => spy.mock.calls));
    expect(logged).not.toContain(TAX_ID);
    expect(logged).not.toContain(SSN);
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });

  test("is independent of the Zvoove export read model", () => {
    const source = readFileSync(path.resolve(__dirname, "../../../lib/lohn/applicant-profile-service.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']@\/lib\/zvoove/);
    expect(source).not.toMatch(/import[^;]*PpExportFields/);
    expect(source).not.toContain("pp-fields");
    expect(source).not.toMatch(/from\s+["']@\/lib\/office/);
  });
});
