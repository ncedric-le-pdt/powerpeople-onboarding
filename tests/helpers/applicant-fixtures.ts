import type { SupabaseClient } from "@supabase/supabase-js";
import {
  generateResumeToken,
  generateResumeTokenId,
  hashResumeToken,
} from "@/lib/applicants/tokens";
import type { Branch } from "@/lib/data/branches";
import { generateSyntheticApplicantEmail } from "./test-data";
import { expectRpcSuccess } from "./rpc";

export type CreatedApplicant = {
  applicantId: string;
  email: string;
  resumeTokenId: string;
  resumeToken: string;
};

/**
 * Creates one synthetic applicant through the real create_applicant_session
 * RPC — never a direct INSERT — exactly like /start does. Uses the
 * production token helpers (lib/applicants/tokens.ts, confirmed
 * importable without server-only) so the hash/id shapes tested here are
 * identical to what the real Server Action generates.
 */
export async function createSyntheticApplicant(
  client: SupabaseClient,
  overrides?: { email?: string; phone?: string },
): Promise<CreatedApplicant> {
  const email = overrides?.email ?? generateSyntheticApplicantEmail();
  const phone = overrides?.phone ?? "+49 151 00000000";
  const resumeToken = generateResumeToken();
  const resumeTokenId = generateResumeTokenId();
  const resumeTokenHash = hashResumeToken(resumeToken);

  const result = await client.rpc("create_applicant_session", {
    p_email: email,
    p_phone: phone,
    p_resume_token_hash: resumeTokenHash,
    p_resume_token_id: resumeTokenId,
  });
  const applicantId = expectRpcSuccess(result) as string;

  return { applicantId, email, resumeTokenId, resumeToken };
}

export type PersonalDataOverrides = Partial<{
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  placeOfBirth: string | null;
  countryOfBirth: string | null;
  nationality: string;
  gender: string | null;
  maritalStatus: string | null;
  branch: Branch;
}>;

const DEFAULT_EU_PERSONAL_DATA: Required<PersonalDataOverrides> = {
  firstName: "Anaïs",
  lastName: "Testperson",
  dateOfBirth: "1990-05-15",
  placeOfBirth: "Berlin",
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  gender: "Männlich",
  maritalStatus: "Ledig",
  branch: "Mannheim",
};

export async function saveValidPersonalData(
  client: SupabaseClient,
  applicantId: string,
  overrides: PersonalDataOverrides = {},
) {
  const values = { ...DEFAULT_EU_PERSONAL_DATA, ...overrides };
  return client.rpc("update_personal_data", {
    p_applicant_id: applicantId,
    p_first_name: values.firstName,
    p_last_name: values.lastName,
    p_date_of_birth: values.dateOfBirth,
    p_place_of_birth: values.placeOfBirth,
    p_country_of_birth: values.countryOfBirth,
    p_nationality: values.nationality,
    p_gender: values.gender,
    p_marital_status: values.maritalStatus,
    p_branch: values.branch,
  });
}

export type AddressOverrides = Partial<{
  street: string;
  houseNumber: string;
  addressAddition: string | null;
  postalCode: string;
  city: string;
  country: string;
  contactPhone: string;
}>;

const DEFAULT_ADDRESS: Required<AddressOverrides> = {
  street: "Musterstraße",
  houseNumber: "12a",
  addressAddition: null,
  postalCode: "10115",
  city: "Berlin",
  country: "Deutschland",
  contactPhone: "+49 151 23456789",
};

export async function saveValidAddress(
  client: SupabaseClient,
  applicantId: string,
  overrides: AddressOverrides = {},
) {
  const values = { ...DEFAULT_ADDRESS, ...overrides };
  return client.rpc("update_address", {
    p_applicant_id: applicantId,
    p_street: values.street,
    p_house_number: values.houseNumber,
    p_address_addition: values.addressAddition,
    p_postal_code: values.postalCode,
    p_city: values.city,
    p_country: values.country,
    p_contact_phone: values.contactPhone,
  });
}

export type EmploymentOverrides = Partial<{
  currentStatus: string;
  otherCurrentStatus: string | null;
  desiredStartDate: string | null;
  hasSecondaryEmployment: boolean;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  apprenticeshipCompanyName: string | null;
}>;

const DEFAULT_EMPLOYMENT: Required<EmploymentOverrides> = {
  currentStatus: "employed",
  otherCurrentStatus: null,
  desiredStartDate: null,
  hasSecondaryEmployment: false,
  secondaryEmploymentType: null,
  secondaryEmploymentOther: null,
  apprenticeshipCompanyName: null,
};

export async function saveValidEmployment(
  client: SupabaseClient,
  applicantId: string,
  overrides: EmploymentOverrides = {},
) {
  const values = { ...DEFAULT_EMPLOYMENT, ...overrides };
  return client.rpc("update_employment", {
    p_applicant_id: applicantId,
    p_current_status: values.currentStatus,
    p_other_current_status: values.otherCurrentStatus,
    p_desired_start_date: values.desiredStartDate,
    p_has_secondary_employment: values.hasSecondaryEmployment,
    p_secondary_employment_type: values.secondaryEmploymentType,
    p_secondary_employment_other: values.secondaryEmploymentOther,
    p_apprenticeship_company_name: values.apprenticeshipCompanyName,
  });
}

export type BankDetailsOverrides = Partial<{
  accountHolder: string;
  iban: string;
  taxId: string | null;
}>;

const DEFAULT_BANK_DETAILS: Required<BankDetailsOverrides> = {
  accountHolder: "Max Mustermann",
  iban: "DE89370400440532013000",
  taxId: null,
};

export async function saveValidBankDetails(
  client: SupabaseClient,
  applicantId: string,
  overrides: BankDetailsOverrides = {},
) {
  const values = { ...DEFAULT_BANK_DETAILS, ...overrides };
  return client.rpc("update_bank_details", {
    p_applicant_id: applicantId,
    p_account_holder: values.accountHolder,
    p_iban: values.iban,
    p_tax_id: values.taxId,
  });
}

export type AdditionalInfoOverrides = Partial<{
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  residencePermitValidUntil: string | null;
  workPermitValidUntil: string | null;
}>;

const DEFAULT_ADDITIONAL_INFO: Required<AdditionalInfoOverrides> = {
  insuranceType: "gesetzlich",
  insuranceStatus: "self",
  providerName: "AOK",
  residencePermitValidUntil: null,
  workPermitValidUntil: null,
};

export async function saveValidAdditionalInfo(
  client: SupabaseClient,
  applicantId: string,
  overrides: AdditionalInfoOverrides = {},
) {
  const values = { ...DEFAULT_ADDITIONAL_INFO, ...overrides };
  return client.rpc("update_additional_info", {
    p_applicant_id: applicantId,
    p_insurance_type: values.insuranceType,
    p_insurance_status: values.insuranceStatus,
    p_provider_name: values.providerName,
    p_residence_permit_valid_until: values.residencePermitValidUntil,
    p_work_permit_valid_until: values.workPermitValidUntil,
  });
}

/**
 * Fills out every step RPC in order for a complete EU (Deutschland)
 * applicant, exactly like the real wizard would, then seeds document
 * requirements. Each step call is asserted to succeed — a failure here
 * means the fixture itself is broken, not the test using it, so it
 * throws immediately via expectRpcSuccess rather than deferring the
 * failure to a confusing downstream assertion. Every field is set
 * through a real RPC — no direct SQL writes.
 */
export async function completeEuApplicantProfile(
  client: SupabaseClient,
  applicantId: string,
): Promise<void> {
  expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(client, applicantId));
  expectRpcSuccess(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-01-01" }));
  expectRpcSuccess(await saveValidBankDetails(client, applicantId));
  expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
  expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}

/**
 * Same as completeEuApplicantProfile, but for a non-EU (Kamerun)
 * applicant. Residence/work permit dates are optional and non-blocking
 * (UX refinement ticket, Change 3) — defaulting both to null exercises
 * the common "submitted without either permit date" path.
 */
export async function completeNonEuApplicantProfile(
  client: SupabaseClient,
  applicantId: string,
  permits: { residencePermitValidUntil: string | null; workPermitValidUntil: string | null } = {
    residencePermitValidUntil: null,
    workPermitValidUntil: null,
  },
): Promise<void> {
  expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" }));
  expectRpcSuccess(await saveValidAddress(client, applicantId));
  expectRpcSuccess(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-01-01" }));
  expectRpcSuccess(await saveValidBankDetails(client, applicantId));
  expectRpcSuccess(
    await saveValidAdditionalInfo(client, applicantId, {
      residencePermitValidUntil: permits.residencePermitValidUntil,
      workPermitValidUntil: permits.workPermitValidUntil,
    }),
  );
  expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}
