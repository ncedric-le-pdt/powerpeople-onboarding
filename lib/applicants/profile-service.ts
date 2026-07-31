import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PersonalDataPayload } from "@/lib/onboarding/personal-data-schema";
import type { AddressPayload } from "@/lib/onboarding/address-schema";
import type { BankDetailsPayload } from "@/lib/onboarding/bank-details-schema";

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
    supabase.from("applicants").select("email").eq("id", applicantId).maybeSingle(),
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
    contactPhone: profileResult.data.contact_phone,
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
