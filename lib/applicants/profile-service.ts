import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PersonalDataPayload } from "@/lib/onboarding/personal-data-schema";
import type { AddressPayload } from "@/lib/onboarding/address-schema";
import type { BankDetailsPayload } from "@/lib/onboarding/bank-details-schema";
import type { EmploymentPayload } from "@/lib/onboarding/employment-schema";
import type { AdditionalInfoPayload } from "@/lib/onboarding/additional-info-schema";
import type { BankIdentification, StoredBankIdentification } from "@/lib/bank/types";
import { toStoredBankIdentification } from "@/lib/bank/stored";
import { toIdentificationRpcParams } from "@/lib/bank/resolve";

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type PersonalDataDraft = {
  firstName: string | null;
  lastName: string | null;
  dateOfBirth: string | null;
  placeOfBirth: string | null;
  countryOfBirth: string | null;
  nationality: string | null;
  salutation: string | null;
  gender: string | null;
  maritalStatus: string | null;
  branch: string | null;
};

/**
 * Loads only the personal-data columns for one applicant. Never returns
 * the full applicant_profiles row — no address/employment/bank/tax/
 * insurance/permit/declaration fields, and definitely no token hash or
 * other security columns (those live on a different table entirely).
 */
export async function loadPersonalDataDraft(
  applicantId: string,
): Promise<PersonalDataDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select(
      "first_name, last_name, date_of_birth, place_of_birth, country_of_birth, nationality, salutation, gender, marital_status, branch",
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
    salutation: data.salutation,
    gender: data.gender,
    maritalStatus: data.marital_status,
    branch: data.branch,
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
    p_salutation: payload.salutation,
    p_gender: payload.gender,
    p_marital_status: payload.maritalStatus,
    p_branch: payload.branch,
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
 * tax/insurance/permit/declaration fields, and definitely no token
 * hash or other security columns.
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
  /** Steuer-ID follow-up answer: true = Ja, false = Nein, null = not answered (never Nein). */
  taxIdProvidedToOtherEmployer: boolean | null;
  socialSecurityNumber: string | null;
  /** BANK-02: what was determined for the stored IBAN (all null for rows saved before BANK-02). */
  bankIdentification: StoredBankIdentification;
};

/**
 * Loads only the bank-details columns for one applicant. Never returns
 * the full applicant_profiles row — no personal-data/address/
 * employment/tax/insurance/permit/declaration fields, and definitely
 * no token hash or other security columns.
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
    .select(
      "account_holder, iban, tax_id, tax_id_provided_to_other_employer, social_security_number, bank_code, bank_name, bic, bank_lookup_status, bank_directory_version, bank_identified_at",
    )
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
    taxIdProvidedToOtherEmployer: data.tax_id_provided_to_other_employer,
    socialSecurityNumber: data.social_security_number,
    bankIdentification: toStoredBankIdentification(data),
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
  /**
   * BANK-02: the bank identification the SERVER derived from payload.iban
   * (never taken from the browser). It is written in the same transaction as
   * the IBAN; null stores none, so no old identification can outlive a changed
   * IBAN.
   */
  identification: BankIdentification | null = null,
): Promise<SaveBankDetailsResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_bank_details", {
    p_applicant_id: applicantId,
    p_account_holder: payload.accountHolder,
    p_iban: payload.iban,
    p_tax_id: payload.taxId,
    p_tax_id_provided_to_other_employer: payload.taxIdProvidedToOtherEmployer,
    p_social_security_number: payload.socialSecurityNumber,
    ...toIdentificationRpcParams(identification),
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
  /**
   * Whether the applicant answered the revised question "Üben Sie aktuell eine Nebenbeschäftigung aus?"
   * (secondary_employment_confirmed_at is set). An older Ja that is not confirmed may have meant a main
   * employment only and has to be reconfirmed before submission; Nein never needs it.
   */
  secondaryEmploymentConfirmed: boolean;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  secondaryEmployerName: string | null;
  apprenticeshipCompanyName: string | null;
  // T2 (columns added in T1, 20261017100000_employment_profile_columns.sql)
  currentEmployerName: string | null;
  currentEmploymentType: string | null;
  hadTempAgencyEmployment18m: boolean | null;
  priorAgencyEmployerName: string | null;
  priorAgencyFrom: string | null;
  priorAgencyTo: string | null;
  priorAgencyClientName: string | null;
  hadShortTermEmploymentThisYear: boolean | null;
  shortTermEmploymentDays: number | null;
  shortTermEmploymentYear: number | null;
};

/**
 * Loads only the employment columns for one applicant. Never returns
 * the full applicant_profiles row — no personal-data/address/bank/tax/
 * insurance/permit/declaration fields, and definitely no token hash or
 * other security columns.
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
 *
 * T2 columns are returned as stored (dates as YYYY-MM-DD strings, the
 * short-term days/year as integers); NULL means "not answered".
 */
export async function loadEmploymentDraft(
  applicantId: string,
): Promise<EmploymentDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select(
      "current_status, other_current_status, preferred_employment_type, desired_start_date, weekly_hours, employment_priority, has_secondary_employment, secondary_employment_confirmed_at, secondary_employment_type, secondary_employment_other, secondary_employer_name, apprenticeship_company_name, current_employer_name, current_employment_type, had_temp_agency_employment_18m, prior_agency_employer_name, prior_agency_from, prior_agency_to, prior_agency_client_name, had_short_term_employment_this_year, short_term_employment_days, short_term_employment_year",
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
    secondaryEmploymentConfirmed: data.secondary_employment_confirmed_at !== null,
    secondaryEmploymentType: data.secondary_employment_type,
    secondaryEmploymentOther: data.secondary_employment_other,
    secondaryEmployerName: data.secondary_employer_name,
    apprenticeshipCompanyName: data.apprenticeship_company_name,
    currentEmployerName: data.current_employer_name,
    currentEmploymentType: data.current_employment_type,
    hadTempAgencyEmployment18m: data.had_temp_agency_employment_18m,
    priorAgencyEmployerName: data.prior_agency_employer_name,
    priorAgencyFrom: data.prior_agency_from,
    priorAgencyTo: data.prior_agency_to,
    priorAgencyClientName: data.prior_agency_client_name,
    hadShortTermEmploymentThisYear: data.had_short_term_employment_this_year,
    shortTermEmploymentDays: data.short_term_employment_days,
    shortTermEmploymentYear: data.short_term_employment_year,
  };
}

export type SaveEmploymentResult =
  | { success: true }
  | { success: false; error: string; code?: "year_changed" };

// update_employment_v2's dedicated error for a short-term answer whose
// calendar year is no longer the current Europe/Berlin year (P0006, hint
// 'year_changed' — see 20261017110000_employment_v2_rpcs.sql).
export const SHORT_TERM_YEAR_CHANGED_MESSAGE =
  "Das Kalenderjahr hat gewechselt. Bitte beantworten Sie die Frage zur kurzfristigen Beschäftigung für das aktuelle Jahr erneut.";

/**
 * Saves the employment draft via the `update_employment_v2` database
 * function (SECURITY DEFINER, atomic) rather than a direct table UPDATE —
 * see the migration for the full privilege reasoning. `applicantId` must
 * already be the server-verified id; this function trusts its caller on
 * that (the Server Action is what performs the actual verification). The
 * payload has already been validated and normalized by employmentSchema
 * and toEmploymentPayload() — this function persists it exactly as
 * given, with no further validation or transformation.
 *
 * Ticket 5.11.3: no longer sends preferredEmploymentType/weeklyHours/
 * employmentPriority — the RPC does not accept them, and their existing
 * stored values are preserved by the RPC simply never touching those
 * columns, not by round-tripping them through this call.
 *
 * T2: calls update_employment_v2 (the old update_employment stays in the
 * database, unchanged, for compatibility only). Every RPC error stays the
 * generic message, except P0006/year_changed, which is returned with
 * code "year_changed" so the form can re-ask the short-term question for
 * the new year.
 */
export async function saveEmployment(
  applicantId: string,
  payload: EmploymentPayload,
  // Required, no default: whether the form that produced this payload showed the revised Nebenbeschäftigung
  // question (see SECONDARY_QUESTION_VERSION). false never confirms and clears an earlier confirmation.
  options: { secondaryQuestionConfirmed: boolean },
): Promise<SaveEmploymentResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_employment_v2", {
    p_applicant_id: applicantId,
    p_current_status: payload.currentStatus,
    p_other_current_status: payload.otherCurrentStatus,
    p_desired_start_date: payload.desiredStartDate,
    p_has_secondary_employment: payload.hasSecondaryEmployment,
    p_secondary_employment_type: payload.secondaryEmploymentType,
    p_secondary_employment_other: payload.secondaryEmploymentOther,
    p_apprenticeship_company_name: payload.apprenticeshipCompanyName,
    p_current_employer_name: payload.currentEmployerName,
    p_current_employment_type: payload.currentEmploymentType,
    p_had_temp_agency_employment_18m: payload.hadTempAgencyEmployment18m,
    p_prior_agency_employer_name: payload.priorAgencyEmployerName,
    p_prior_agency_from: payload.priorAgencyFrom,
    p_prior_agency_to: payload.priorAgencyTo,
    p_prior_agency_client_name: payload.priorAgencyClientName,
    p_had_short_term_employment_this_year: payload.hadShortTermEmploymentThisYear,
    p_short_term_employment_days: payload.shortTermEmploymentDays,
    p_short_term_employment_year: payload.shortTermEmploymentYear,
    p_secondary_employer_name: payload.secondaryEmployerName,
    // true only when the form identified itself as the revised wording AND the payload carries an explicit
    // Ja/Nein (the schema refuses an empty answer); otherwise null, which never confirms.
    p_secondary_question_confirmed: options.secondaryQuestionConfirmed ? true : null,
  });

  if (error) {
    console.error("Failed to save employment", {
      code: error.code ?? "UNKNOWN",
    });
    if (error.code === "P0006" && error.hint === "year_changed") {
      return { success: false, error: SHORT_TERM_YEAR_CHANGED_MESSAGE, code: "year_changed" };
    }
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

/**
 * Ticket 5.13.1: persists only current_status, immediately, so the
 * school/university certificate upload card can appear right after the
 * Select changes instead of waiting for the full "Speichern und
 * weiter" save. Deliberately narrower than saveEmployment/
 * update_employment — no other Employment column, applicants.current_step,
 * or last_activity_at is touched, so this can never advance the step or
 * satisfy update_employment's own completeness validation. The real
 * save (saveEmployment) still runs unchanged when the applicant clicks
 * "Speichern und weiter".
 */
export async function saveEmploymentCurrentStatus(
  applicantId: string,
  currentStatus: string,
): Promise<SaveEmploymentResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_employment_current_status", {
    p_applicant_id: applicantId,
    p_current_status: currentStatus,
  });

  if (error) {
    console.error("Failed to save employment current status early", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}

export type AdditionalInfoDraft = {
  insuranceType: string | null;
  insuranceStatus: string | null;
  providerName: string | null;
  // Server-derived (Ticket 5.11.6B), never applicant-controlled — set
  // exclusively by update_personal_data from the applicant's saved
  // nationality. true/false once nationality is valid; null until then.
  // Used only to decide UI visibility and to configure
  // createAdditionalInfoSchema — never rendered as an editable field.
  isEuCitizen: boolean | null;
  // Residence/work permit are no longer yes/no questions (UX
  // refinement ticket) — the applicant sees "Aufenthaltstitel/
  // Arbeitserlaubnis gültig bis [Datum]" directly, each with its own
  // inline document upload. Both dates stay optional regardless of EU
  // status (no way to distinguish "permanent, no expiry" from "not yet
  // answered"), same reasoning the single prior permitValidUntil column
  // already established.
  residencePermitValidUntil: string | null;
  workPermitValidUntil: string | null;
};

/**
 * Loads only the "Weitere Angaben" columns for one applicant. Never
 * returns the full applicant_profiles row — no personal-data/address/
 * employment/bank/tax/declaration fields, and definitely no token hash
 * or other security columns. Emergency Contact is gone entirely
 * (Ticket 5.11.6A) — no emergency_* column is selected here.
 *
 * isEuCitizen is returned as-is (a real boolean | null) — see the
 * AdditionalInfoDraft field comment for why.
 */
export async function loadAdditionalInfoDraft(
  applicantId: string,
): Promise<AdditionalInfoDraft | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("applicant_profiles")
    .select(
      "insurance_type, insurance_status, provider_name, is_eu_citizen, residence_permit_valid_until, work_permit_valid_until",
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
    insuranceType: data.insurance_type,
    insuranceStatus: data.insurance_status,
    providerName: data.provider_name,
    isEuCitizen: data.is_eu_citizen,
    residencePermitValidUntil: data.residence_permit_valid_until,
    workPermitValidUntil: data.work_permit_valid_until,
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
 * actual verification). The payload has already been validated by the
 * server-derived-EU-aware createAdditionalInfoSchema(isEuCitizen) and
 * converted by toAdditionalInfoPayload() — this function persists it
 * exactly as given, with no further validation or transformation.
 */
export async function saveAdditionalInfo(
  applicantId: string,
  payload: AdditionalInfoPayload,
): Promise<SaveAdditionalInfoResult> {
  const supabase = createAdminClient();

  const { error } = await supabase.rpc("update_additional_info", {
    p_applicant_id: applicantId,
    p_insurance_type: payload.insuranceType,
    p_insurance_status: payload.insuranceStatus,
    p_provider_name: payload.providerName,
    p_residence_permit_valid_until: payload.residencePermitValidUntil,
    p_work_permit_valid_until: payload.workPermitValidUntil,
  });

  if (error) {
    console.error("Failed to save additional info", {
      code: error.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true };
}
