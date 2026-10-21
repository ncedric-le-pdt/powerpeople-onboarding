// Single description of what staff Bearbeiten may touch: sections, their
// fields, German labels and which fields reach Zvoove. Pure data/functions
// (no server-only import) so the server service, the forms and the tests all
// read the same definition. The section key lists mirror
// public.internal_staff_section_keys in the database exactly (a test pins
// both lists together): the database stays the authority for what is
// writable, this registry only describes it.
//
// Deliberately NOT part of any section: nationality, is_eu_citizen, branch,
// applicants.email / applicants.phone, status / step / activity columns,
// declarations, tokens, the legacy employment columns and the stored
// short-term calendar year.

export const STAFF_SECTIONS = [
  "personal",
  "address",
  "employment",
  "bank",
  "tax",
  "insurance",
  "residence",
] as const;

export type StaffSection = (typeof STAFF_SECTIONS)[number];

export type StaffRole = "office" | "lohn";

export type StaffValueKind = "text" | "bool" | "int" | "date";

export type StaffFieldDefinition = {
  /** Database column and history field key. */
  key: string;
  /** Name of the matching field in the canonical Zod form schemas. */
  formKey: string;
  kind: StaffValueKind;
  /** German label shown in the history and the forms' summaries. */
  label: string;
  /** True when the Zvoove export transfers this field (lib/zvoove/outbound/pp-fields.ts + canonicalize.ts). */
  zvoove: boolean;
};

function field(
  key: string,
  formKey: string,
  kind: StaffValueKind,
  label: string,
  zvoove = false,
): StaffFieldDefinition {
  return { key, formKey, kind, label, zvoove };
}

export const STAFF_SECTION_FIELDS: Record<StaffSection, readonly StaffFieldDefinition[]> = {
  personal: [
    field("salutation", "salutation", "text", "Anrede", true),
    field("first_name", "firstName", "text", "Vorname"),
    field("last_name", "lastName", "text", "Nachname"),
    field("date_of_birth", "dateOfBirth", "date", "Geburtsdatum", true),
    field("place_of_birth", "placeOfBirth", "text", "Geburtsort", true),
    field("country_of_birth", "countryOfBirth", "text", "Geburtsland", true),
    field("gender", "gender", "text", "Geschlecht", true),
    field("marital_status", "maritalStatus", "text", "Familienstand", true),
  ],
  address: [
    field("street", "street", "text", "Straße", true),
    field("house_number", "houseNumber", "text", "Hausnummer", true),
    field("address_addition", "addressAddition", "text", "Adresszusatz", true),
    field("postal_code", "postalCode", "text", "Postleitzahl", true),
    field("city", "city", "text", "Stadt", true),
    field("country", "country", "text", "Land", true),
    field("contact_phone", "contactPhone", "text", "Telefonnummer", true),
  ],
  employment: [
    field("current_status", "currentStatus", "text", "Aktueller Status"),
    field("other_current_status", "otherCurrentStatus", "text", "Sonstiger Status"),
    field("desired_start_date", "desiredStartDate", "date", "Frühestmöglicher Eintrittstermin"),
    field("has_secondary_employment", "hasSecondaryEmployment", "bool", "Aktuelle Nebenbeschäftigung"),
    field("secondary_employment_type", "secondaryEmploymentType", "text", "Art der Nebenbeschäftigung"),
    field("secondary_employment_other", "secondaryEmploymentOther", "text", "Sonstige Nebenbeschäftigung"),
    field("secondary_employer_name", "secondaryEmployerName", "text", "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)"),
    field("apprenticeship_company_name", "apprenticeshipCompanyName", "text", "Ausbildungsbetrieb"),
    field("current_employer_name", "currentEmployerName", "text", "Arbeitgeber"),
    field("current_employment_type", "currentEmploymentType", "text", "Beschäftigungsumfang"),
    field("had_temp_agency_employment_18m", "hadTempAgencyEmployment18m", "bool", "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)"),
    field("prior_agency_employer_name", "priorAgencyEmployerName", "text", "Personaldienstleister (Arbeitgeber)"),
    field("prior_agency_from", "priorAgencyFrom", "date", "Vorbeschäftigung von"),
    field("prior_agency_to", "priorAgencyTo", "date", "Vorbeschäftigung bis"),
    field("prior_agency_client_name", "priorAgencyClientName", "text", "Kunde / Einsatzbetrieb"),
    field("had_short_term_employment_this_year", "hadShortTermEmploymentThisYear", "bool", "Kurzfristige Beschäftigung"),
    field("short_term_employment_days", "shortTermEmploymentDays", "int", "Tage kurzfristiger Beschäftigung"),
  ],
  bank: [
    field("account_holder", "accountHolder", "text", "Kontoinhaber"),
    field("iban", "iban", "text", "IBAN", true),
  ],
  tax: [
    field("tax_id", "taxId", "text", "Steuer-ID"),
    field(
      "tax_id_provided_to_other_employer",
      "taxIdProvidedToOtherEmployer",
      "bool",
      "Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet",
    ),
  ],
  insurance: [
    field("social_security_number", "socialSecurityNumber", "text", "Sozialversicherungsnummer"),
    field("insurance_type", "insuranceType", "text", "Versicherungsart"),
    field("insurance_status", "insuranceStatus", "text", "Versicherungsstatus"),
    field("provider_name", "providerName", "text", "Krankenkasse"),
  ],
  residence: [
    field("residence_permit_valid_until", "residencePermitValidUntil", "date", "Aufenthaltstitel gültig bis"),
    field("work_permit_valid_until", "workPermitValidUntil", "date", "Arbeitserlaubnis gültig bis", true),
  ],
};

export const STAFF_SECTION_LABELS: Record<StaffSection, string> = {
  personal: "Persönliche Daten",
  address: "Adresse",
  employment: "Beschäftigung",
  bank: "Bank",
  tax: "Steuer",
  insurance: "Versicherung",
  residence: "Aufenthalt",
};

export const STAFF_SECTION_KEYS: Record<StaffSection, readonly string[]> = Object.fromEntries(
  STAFF_SECTIONS.map((section) => [section, STAFF_SECTION_FIELDS[section].map((f) => f.key)]),
) as unknown as Record<StaffSection, readonly string[]>;

const ALL_FIELDS: readonly StaffFieldDefinition[] = STAFF_SECTIONS.flatMap((s) => STAFF_SECTION_FIELDS[s]);

export const STAFF_FIELD_KEYS: readonly string[] = ALL_FIELDS.map((f) => f.key);

const FIELD_BY_KEY = new Map(ALL_FIELDS.map((f) => [f.key, f]));

export function isStaffSection(value: unknown): value is StaffSection {
  return typeof value === "string" && (STAFF_SECTIONS as readonly string[]).includes(value);
}

export function staffFieldLabel(key: string): string {
  return FIELD_BY_KEY.get(key)?.label ?? key;
}

/** Whether a Lohn correction of any of these fields differs from what Zvoove was sent. */
export function touchesZvooveField(changedKeys: readonly string[]): boolean {
  return changedKeys.some((key) => FIELD_BY_KEY.get(key)?.zvoove === true);
}

/** Sensitive fields are stored in the history masked / as "changed" only. */
export const STAFF_MASKED_HISTORY_KEYS: readonly string[] = ["iban", "tax_id"];
export const STAFF_CHANGED_ONLY_HISTORY_KEYS: readonly string[] = ["social_security_number"];
