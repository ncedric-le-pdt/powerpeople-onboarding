import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PersonalDataPayload } from "@/lib/onboarding/personal-data-schema";
import type { AddressPayload } from "@/lib/onboarding/address-schema";
import type { BankDetailsPayload } from "@/lib/onboarding/bank-details-schema";
import type { EmploymentPayload } from "@/lib/onboarding/employment-schema";
import type { AdditionalInfoPayload } from "@/lib/onboarding/additional-info-schema";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type PersonalDataDraft = {
  firstName: string | null;
  lastName: string | null;
  dateOfBirth: string | null;
  placeOfBirth: string | null;
  countryOfBirth: string | null;
  nationality: string | null;
  gender: string | null;
  maritalStatus: string | null;
};

/**
 * Loads only the personal-data columns for one applicant. Never returns
 * the full applicant_profiles row — no address/employment/bank/tax/
 * health-insurance/emergency-contact/permit/declaration fields, and
 * definitely no token hash or other security columns (those live on a
 * different table entirely).
 */
export async function loadPersonalDataDraft(
  applicantId: string,
): Promise<PersonalDataDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select(
      "first_name, last_name, date_of_birth, place_of_birth, country_of_birth, nationality, gender, marital_status",
    )
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load personal data draft", {
      code: error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!data) {
    return null;
  }

  return {
    firstName: data.first_name,
    lastName: data.last_name,
    dateOfBirth: data.date_of_birth,
    placeOfBirth: data.place_of_birth,
    countryOfBirth: data.country_of_birth,
    nationality: data.nationality,
    gender: data.gender,
    maritalStatus: data.marital_status,
  };
}

export type SavePersonalDataResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Saves the personal-data draft via the `update_personal_data` database
 * function (SECURITY DEFINER, atomic) rather than a direct table UPDATE —
 * see the migration for the full privilege reasoning. `applicantId` must
 * already be the server-verified id; this function trusts its caller on
 * that (the Server Action is what performs the actual verification).
 */
export async function savePersonalData(
  applicantId: string,
  payload: PersonalDataPayload,
): Promise<SavePersonalDataResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_personal_data", {
    p_applicant_id: applicantId,
    p_first_name: payload.firstName,
    p_last_name: payload.lastName,
    p_date_of_birth: payload.dateOfBirth,
    p_place_of_birth: payload.placeOfBirth,
    p_country_of_birth: payload.countryOfBirth,
    p_nationality: payload.nationality,
    p_gender: payload.gender,
    p_marital_status: payload.maritalStatus,
  });

  if (error) {
    console.error("Failed to save personal data", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

export type AddressDraft = {
  email: string | null;
  street: string | null;
  houseNumber: string | null;
  addressAddition: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;
  contactPhone: string | null;
};

/**
 * Loads only the address/contact columns for one applicant, plus the
 * read-only intake email from `applicants` (see the Ticket 5.3 migration
 * for why email lives only there and is never duplicated). Never returns
 * the full applicant_profiles row — no personal-data/employment/bank/
 * tax/health-insurance/emergency-contact/permit/declaration fields, and
 * definitely no token hash or other security columns.
 *
 * contactPhone falls back to the intake `applicants.phone` only when
 * `applicant_profiles.contact_phone` is still null — see Ticket 5.11.1:
 * contact_phone remains the sole authoritative, editable value once the
 * applicant has ever saved Address; this fallback only prefills the
 * field the first time, so the applicant never has to retype the number
 * they already gave at /start. Never writes contact_phone or phone —
 * this is a read-time fallback only, applied after both queries return.
 *
 * The two tables are queried in parallel since neither depends on the
 * other's result.
 */
export async function loadAddressDraft(
  applicantId: string,
): Promise<AddressDraft | null> {
  const supabase = createAdminClient();

  const [profileResult, applicantResult] = await Promise.all([
    supabase
      .from("applicant_profiles")
      .select(
        "street, house_number, address_addition, postal_code, city, country, contact_phone",
      )
      .eq("applicant_id", applicantId)
      .maybeSingle(),
    supabase.from("applicants").select("email, phone").eq("id", applicantId).maybeSingle(),
  ]);

  if (profileResult.error) {
    console.error("Failed to load address draft", {
      code: profileResult.error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (applicantResult.error) {
    console.error("Failed to load address draft", {
      code: applicantResult.error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!profileResult.data) {
    return null;
  }

  return {
    email: applicantResult.data?.email ?? null,
    street: profileResult.data.street,
    houseNumber: profileResult.data.house_number,
    addressAddition: profileResult.data.address_addition,
    postalCode: profileResult.data.postal_code,
    city: profileResult.data.city,
    country: profileResult.data.country,
    contactPhone: profileResult.data.contact_phone ?? applicantResult.data?.phone ?? null,
  };
}

export type SaveAddressResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Saves the address draft via the `update_address` database function
 * (SECURITY DEFINER, atomic) rather than a direct table UPDATE — see the
 * migration for the full privilege reasoning. `applicantId` must already
 * be the server-verified id; this function trusts its caller on that
 * (the Server Action is what performs the actual verification).
 */
export async function saveAddress(
  applicantId: string,
  payload: AddressPayload,
): Promise<SaveAddressResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_address", {
    p_applicant_id: applicantId,
    p_street: payload.street,
    p_house_number: payload.houseNumber,
    p_address_addition: payload.addressAddition,
    p_postal_code: payload.postalCode,
    p_city: payload.city,
    p_country: payload.country,
    p_contact_phone: payload.contactPhone,
  });

  if (error) {
    console.error("Failed to save address", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

export type BankDetailsDraft = {
  accountHolder: string | null;
  iban: string | null;
  taxId: string | null;
};

/**
 * Loads only the bank-details columns for one applicant. Never returns
 * the full applicant_profiles row — no personal-data/address/
 * employment/tax/health-insurance/emergency-contact/permit/declaration
 * fields, and definitely no token hash or other security columns.
 *
 * The database is assumed to already hold normalized values (the Zod
 * schema normalizes the IBAN before it is ever saved) — this function
 * performs no further normalization or validation of its own.
 */
export async function loadBankDetailsDraft(
  applicantId: string,
): Promise<BankDetailsDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select("account_holder, iban, tax_id")
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load bank details draft", {
      code: error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!data) {
    return null;
  }

  return {
    accountHolder: data.account_holder,
    iban: data.iban,
    taxId: data.tax_id,
  };
}

export type SaveBankDetailsResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Saves the bank-details draft via the `update_bank_details` database
 * function (SECURITY DEFINER, atomic) rather than a direct table UPDATE —
 * see the migration for the full privilege reasoning. `applicantId` must
 * already be the server-verified id; this function trusts its caller on
 * that (the Server Action is what performs the actual verification). The
 * payload has already been normalized by the Zod schema — this function
 * persists it exactly as given, with no further transformation.
 */
export async function saveBankDetails(
  applicantId: string,
  payload: BankDetailsPayload,
): Promise<SaveBankDetailsResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_bank_details", {
    p_applicant_id: applicantId,
    p_account_holder: payload.accountHolder,
    p_iban: payload.iban,
    p_tax_id: payload.taxId,
  });

  if (error) {
    console.error("Failed to save bank details", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

export type EmploymentDraft = {
  currentStatus: string | null;
  otherCurrentStatus: string | null;
  preferredEmploymentType: string | null;
  desiredStartDate: string | null;
  weeklyHours: string | null;
  employmentPriority: string | null;
  hasSecondaryEmployment: boolean | null;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  apprenticeshipCompanyName: string | null;
};

/**
 * Loads only the employment columns for one applicant. Never returns
 * the full applicant_profiles row — no personal-data/address/bank/tax/
 * health-insurance/emergency-contact/permit/declaration fields, and
 * definitely no token hash or other security columns.
 *
 * weeklyHours is converted to a string here (String(data.weekly_hours))
 * so it can be used directly as a form default value — Supabase may
 * return a Postgres numeric column as a number or a string depending on
 * runtime behavior, and the form layer always wants a string. This is
 * a representation conversion only, not a business validation: no
 * range/format checking happens here, and no comma/dot normalization
 * is applied (the database already holds PostgreSQL's canonical
 * numeric representation).
 *
 * hasSecondaryEmployment/secondaryEmploymentType/secondaryEmploymentOther/
 * apprenticeshipCompanyName (Ticket 5.11.2) are returned as plain
 * nullable values with no representation conversion — secondaryEmploymentType
 * passes the enum's stored text label straight through, same as every
 * other enum-backed draft field in this file (currentStatus, gender,
 * etc.).
 */
export async function loadEmploymentDraft(
  applicantId: string,
): Promise<EmploymentDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select(
      "current_status, other_current_status, preferred_employment_type, desired_start_date, weekly_hours, employment_priority, has_secondary_employment, secondary_employment_type, secondary_employment_other, apprenticeship_company_name",
    )
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load employment draft", {
      code: error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!data) {
    return null;
  }

  return {
    currentStatus: data.current_status,
    otherCurrentStatus: data.other_current_status,
    preferredEmploymentType: data.preferred_employment_type,
    desiredStartDate: data.desired_start_date,
    weeklyHours: data.weekly_hours === null ? null : String(data.weekly_hours),
    employmentPriority: data.employment_priority,
    hasSecondaryEmployment: data.has_secondary_employment,
    secondaryEmploymentType: data.secondary_employment_type,
    secondaryEmploymentOther: data.secondary_employment_other,
    apprenticeshipCompanyName: data.apprenticeship_company_name,
  };
}

export type SaveEmploymentResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Saves the employment draft via the `update_employment` database
 * function (SECURITY DEFINER, atomic) rather than a direct table UPDATE —
 * see the migration for the full privilege reasoning. `applicantId` must
 * already be the server-verified id; this function trusts its caller on
 * that (the Server Action is what performs the actual verification). The
 * payload has already been validated and normalized by employmentSchema
 * and toEmploymentPayload() — this function persists it exactly as
 * given, with no further validation or transformation.
 *
 * hasSecondaryEmployment/secondaryEmploymentType/secondaryEmploymentOther/
 * apprenticeshipCompanyName (Ticket 5.11.2) are optional on
 * EmploymentPayload — no caller populates them yet, so `?? null`
 * mirrors that absence exactly, matching what update_employment already
 * accepts for every other nullable parameter.
 */
export async function saveEmployment(
  applicantId: string,
  payload: EmploymentPayload,
): Promise<SaveEmploymentResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_employment", {
    p_applicant_id: applicantId,
    p_current_status: payload.currentStatus,
    p_other_current_status: payload.otherCurrentStatus,
    p_preferred_employment_type: payload.preferredEmploymentType,
    p_desired_start_date: payload.desiredStartDate,
    p_weekly_hours: payload.weeklyHours,
    p_employment_priority: payload.employmentPriority,
    p_has_secondary_employment: payload.hasSecondaryEmployment ?? null,
    p_secondary_employment_type: payload.secondaryEmploymentType ?? null,
    p_secondary_employment_other: payload.secondaryEmploymentOther ?? null,
    p_apprenticeship_company_name: payload.apprenticeshipCompanyName ?? null,
  });

  if (error) {
    console.error("Failed to save employment", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

// Converts a nullable Postgres boolean into the form-safe string
// representation the "Weitere Angaben" form uses for its three yes/no
// questions (isEuCitizen, hasResidencePermit, hasWorkPermit) — a
// representation conversion only, not a business validation.
function booleanToYesNo(value: boolean | null): string | null {
  if (value === null) return null;
  return value ? "yes" : "no";
}

export type AdditionalInfoDraft = {
  healthInsuranceType: string | null;
  healthInsuranceProviderName: string | null;
  emergencyFirstName: string | null;
  emergencyLastName: string | null;
  emergencyRelationship: string | null;
  emergencyPhone: string | null;
  isEuCitizen: string | null;
  hasResidencePermit: string | null;
  hasWorkPermit: string | null;
  permitValidUntil: string | null;
};

/**
 * Loads only the "Weitere Angaben" columns for one applicant. Never
 * returns the full applicant_profiles row — no personal-data/address/
 * employment/bank/tax/declaration fields, and definitely no token hash
 * or other security columns.
 *
 * isEuCitizen, hasResidencePermit, and hasWorkPermit are converted from
 * nullable Postgres booleans to the form-safe "yes"/"no"/null strings
 * via booleanToYesNo() — a representation conversion only, not a
 * business validation.
 */
export async function loadAdditionalInfoDraft(
  applicantId: string,
): Promise<AdditionalInfoDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select(
      "health_insurance_type, health_insurance_provider_name, emergency_first_name, emergency_last_name, emergency_relationship, emergency_phone, is_eu_citizen, has_residence_permit, has_work_permit, permit_valid_until",
    )
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error) {
    console.error("Failed to load additional info draft", {
      code: error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!data) {
    return null;
  }

  return {
    healthInsuranceType: data.health_insurance_type,
    healthInsuranceProviderName: data.health_insurance_provider_name,
    emergencyFirstName: data.emergency_first_name,
    emergencyLastName: data.emergency_last_name,
    emergencyRelationship: data.emergency_relationship,
    emergencyPhone: data.emergency_phone,
    isEuCitizen: booleanToYesNo(data.is_eu_citizen),
    hasResidencePermit: booleanToYesNo(data.has_residence_permit),
    hasWorkPermit: booleanToYesNo(data.has_work_permit),
    permitValidUntil: data.permit_valid_until,
  };
}

export type SaveAdditionalInfoResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Saves the additional-info draft via the `update_additional_info`
 * database function (SECURITY DEFINER, atomic) rather than a direct
 * table UPDATE — see the migration for the full privilege reasoning.
 * `applicantId` must already be the server-verified id; this function
 * trusts its caller on that (the Server Action is what performs the
 * actual verification). The payload has already been validated and
 * converted by additionalInfoSchema and toAdditionalInfoPayload() — this
 * function persists it exactly as given, with no further validation or
 * transformation.
 */
export async function saveAdditionalInfo(
  applicantId: string,
  payload: AdditionalInfoPayload,
): Promise<SaveAdditionalInfoResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_additional_info", {
    p_applicant_id: applicantId,
    p_health_insurance_type: payload.healthInsuranceType,
    p_health_insurance_provider_name: payload.healthInsuranceProviderName,
    p_emergency_first_name: payload.emergencyFirstName,
    p_emergency_last_name: payload.emergencyLastName,
    p_emergency_relationship: payload.emergencyRelationship,
    p_emergency_phone: payload.emergencyPhone,
    p_is_eu_citizen: payload.isEuCitizen,
    p_has_residence_permit: payload.hasResidencePermit,
    p_has_work_permit: payload.hasWorkPermit,
    p_permit_valid_until: payload.permitValidUntil,
  });

  if (error) {
    console.error("Failed to save additional info", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}
