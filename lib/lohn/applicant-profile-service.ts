import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

// PowerPeople applicant data Lohn needs BEYOND the Zvoove cross-check:
// Aufenthalt, Beschäftigung, Steuer, Sozialversicherung. Deliberately
// independent of the export read model (PpExportFields) — none of these
// fields is transferred to Zvoove, and adding them there just to display
// them would put them on the export path.
//
// lohn_get_applicant_profile authorizes itself exactly like the other
// lohn_* read RPCs: the branch is derived from lohn_users inside the
// database (42501 for a non-Lohn id) and the applicant must be a Lohn
// work item of that branch (P0002 otherwise). The caller passes only the
// Lohn user id from the verified session.
//
// taxId and socialSecurityNumber are the FULL stored values — approved
// for authorized Lohn staff (payroll). They are rendered only by the
// server-side Lohn profile section, never logged, never exported, and
// never handed to a client component.

export type LohnCurrentStatus =
  | "school_student"
  | "university_student"
  | "apprentice"
  | "employed"
  | "working_student"
  | "job_seeking"
  | "other";

export type LohnCurrentEmploymentType = "full_time" | "part_time";

/** Exactly the lohn_get_applicant_profile columns. Every NULL is kept as NULL ("not answered"). */
export type LohnApplicantProfile = {
  applicantId: string;

  isEuCitizen: boolean | null;
  residencePermitValidUntil: string | null;
  workPermitValidUntil: string | null;

  currentStatus: LohnCurrentStatus | null;
  otherCurrentStatus: string | null;
  apprenticeshipCompanyName: string | null;
  currentEmployerName: string | null;
  currentEmploymentType: LohnCurrentEmploymentType | null;
  desiredStartDate: string | null;
  hasSecondaryEmployment: boolean | null;
  /** NULL = a stored Ja was given for the earlier, broader question (see displaySecondaryEmployment). */
  secondaryEmploymentConfirmedAt: string | null;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  secondaryEmployerName: string | null;
  hadTempAgencyEmployment18m: boolean | null;
  priorAgencyEmployerName: string | null;
  priorAgencyFrom: string | null;
  priorAgencyTo: string | null;
  priorAgencyClientName: string | null;
  hadShortTermEmploymentThisYear: boolean | null;
  shortTermEmploymentDays: number | null;
  shortTermEmploymentYear: number | null;

  /** Full value, not masked (approved for authorized Lohn staff). */
  taxId: string | null;
  /** true = Ja, false = Nein, null = not answered (historical rows; never Nein). */
  taxIdProvidedToOtherEmployer: boolean | null;

  /** Full value, not masked (approved for authorized Lohn staff). */
  socialSecurityNumber: string | null;
  insuranceType: string | null;
  insuranceStatus: string | null;
  providerName: string | null;
};

export type GetLohnApplicantProfileResult =
  | { status: "found"; profile: LohnApplicantProfile }
  | { status: "not_found" };

type ProfileRpcRow = {
  applicant_id: string;
  is_eu_citizen: boolean | null;
  residence_permit_valid_until: string | null;
  work_permit_valid_until: string | null;
  current_status: LohnCurrentStatus | null;
  other_current_status: string | null;
  apprenticeship_company_name: string | null;
  current_employer_name: string | null;
  current_employment_type: LohnCurrentEmploymentType | null;
  desired_start_date: string | null;
  has_secondary_employment: boolean | null;
  secondary_employment_confirmed_at: string | null;
  secondary_employment_type: string | null;
  secondary_employment_other: string | null;
  secondary_employer_name: string | null;
  had_temp_agency_employment_18m: boolean | null;
  prior_agency_employer_name: string | null;
  prior_agency_from: string | null;
  prior_agency_to: string | null;
  prior_agency_client_name: string | null;
  had_short_term_employment_this_year: boolean | null;
  short_term_employment_days: number | null;
  short_term_employment_year: number | null;
  tax_id: string | null;
  tax_id_provided_to_other_employer: boolean | null;
  social_security_number: string | null;
  insurance_type: string | null;
  insurance_status: string | null;
  provider_name: string | null;
};

/**
 * `not_found` covers a missing applicant, another branch's applicant and
 * one that is not (or no longer) a Lohn work item — the database does not
 * distinguish them. Anything else (including 42501) throws. Only the
 * error code is ever logged, never a profile value.
 */
export async function getLohnApplicantProfile(
  lohnUserId: string,
  applicantId: string,
): Promise<GetLohnApplicantProfileResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("lohn_get_applicant_profile", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });

  if (error) {
    if (error.code === "P0002") {
      return { status: "not_found" };
    }
    console.error("Failed to load lohn applicant profile", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn applicant profile");
  }

  const row = ((data ?? []) as ProfileRpcRow[])[0];
  if (!row) {
    return { status: "not_found" };
  }

  return {
    status: "found",
    profile: {
      applicantId: row.applicant_id,

      isEuCitizen: row.is_eu_citizen,
      residencePermitValidUntil: row.residence_permit_valid_until,
      workPermitValidUntil: row.work_permit_valid_until,

      currentStatus: row.current_status,
      otherCurrentStatus: row.other_current_status,
      apprenticeshipCompanyName: row.apprenticeship_company_name,
      currentEmployerName: row.current_employer_name,
      currentEmploymentType: row.current_employment_type,
      desiredStartDate: row.desired_start_date,
      hasSecondaryEmployment: row.has_secondary_employment,
      secondaryEmploymentConfirmedAt: row.secondary_employment_confirmed_at,
      secondaryEmploymentType: row.secondary_employment_type,
      secondaryEmploymentOther: row.secondary_employment_other,
      secondaryEmployerName: row.secondary_employer_name,
      hadTempAgencyEmployment18m: row.had_temp_agency_employment_18m,
      priorAgencyEmployerName: row.prior_agency_employer_name,
      priorAgencyFrom: row.prior_agency_from,
      priorAgencyTo: row.prior_agency_to,
      priorAgencyClientName: row.prior_agency_client_name,
      hadShortTermEmploymentThisYear: row.had_short_term_employment_this_year,
      shortTermEmploymentDays: row.short_term_employment_days,
      shortTermEmploymentYear: row.short_term_employment_year,

      taxId: row.tax_id,
      taxIdProvidedToOtherEmployer: row.tax_id_provided_to_other_employer,

      socialSecurityNumber: row.social_security_number,
      insuranceType: row.insurance_type,
      insuranceStatus: row.insurance_status,
      providerName: row.provider_name,
    },
  };
}
