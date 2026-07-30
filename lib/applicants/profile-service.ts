import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PersonalDataPayload } from "@/lib/onboarding/personal-data-schema";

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
