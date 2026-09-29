import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { PpExportFields } from "./canonicalize";

/**
 * Reads exactly the approved PowerPeople-owned export fields for one
 * applicant (Ticket T9.2, extended with country of birth, nationality,
 * gender and marital status) — nothing else. Branch/eligibility
 * authorization already happened one layer up, inside
 * zvoove_export_acquire_claim, before this is ever called; this is a
 * plain service_role read, not a new authorization boundary.
 *
 * Two separate queries (not an embed) — `email` lives on `applicants`,
 * every other field on `applicant_profiles` — kept simple and explicit
 * rather than relying on PostgREST's embed syntax for a 1:1 relation.
 */
export async function fetchPpExportFields(applicantId: string): Promise<PpExportFields | null> {
  const supabase = createAdminClient();

  const { data: applicant, error: applicantError } = await supabase
    .from("applicants")
    .select("email")
    .eq("id", applicantId)
    .maybeSingle();

  if (applicantError || !applicant) {
    return null;
  }

  const { data: profile, error: profileError } = await supabase
    .from("applicant_profiles")
    .select(
      "date_of_birth, place_of_birth, contact_phone, street, house_number, address_addition, postal_code, city, country, iban, work_permit_valid_until, country_of_birth, nationality, gender, marital_status, social_security_number",
    )
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (profileError || !profile) {
    return null;
  }

  return {
    dateOfBirth: profile.date_of_birth,
    placeOfBirth: profile.place_of_birth,
    email: applicant.email,
    contactPhone: profile.contact_phone,
    street: profile.street,
    houseNumber: profile.house_number,
    addressAddition: profile.address_addition,
    postalCode: profile.postal_code,
    city: profile.city,
    country: profile.country,
    iban: profile.iban,
    workPermitValidUntil: profile.work_permit_valid_until,
    countryOfBirth: profile.country_of_birth,
    nationality: profile.nationality,
    gender: profile.gender,
    maritalStatus: profile.marital_status,
    socialSecurityNumber: profile.social_security_number,
  };
}
