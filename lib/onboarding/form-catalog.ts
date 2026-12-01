// Versioned catalog of the applicant questionnaire as it is PRESENTED to the
// applicant: sections, question wording, helper texts, options, which
// questions apply under which answers, and the wording of the submission
// confirmations.
//
// Why this exists: the submission snapshot (applicant_submissions) must record
// the exact wording and answers of what was submitted. The database builds the
// snapshot from this catalog, stored immutably in onboarding_form_versions.
//
// IMMUTABILITY: a version, once seeded into any database, never changes. Any
// change to wording, options or applicability = a NEW version (new constant,
// new catalog object, new seed migration) — never an edit of an existing one.
// tests/unit/onboarding/form-catalog.test.ts pins the hash of every released
// version and compares the wording with the live form components, so an
// accidental edit fails CI.
//
// This file is deliberately self-contained (no imports): the catalog must not
// silently follow later edits of option lists elsewhere, and it must stay
// loadable from any runtime.
//
// Placeholders: {year} = Berlin calendar year at submission,
// {window_start} = DD.MM.YYYY start of the rolling 18-month window at
// submission. Applicability rules reference FIELD IDS (not columns) so a
// dependent of a not-applicable question is itself not applicable.

// Released versions. A version is immutable once any database holds it.
//   v1  the wording the first deployed application shows (EIN-01B). Also the only version
//       bound to legacy five-argument callers, which cannot confirm a catalog.
//   v2  v1 plus the bank identification facts (EIN-01C). Declarations, questions and rules
//       are unchanged; nothing about the applicant's legal declarations was reworded.
export const FORM_VERSION_2026_10_26_V1 = "2026-10-26-v1";
export const FORM_VERSION_2026_10_26_V2 = "2026-10-26-v2";
//   v3  v2 with the wording of declaration.information_correct changed (the applicant also
//       confirms having made the statements personally and that changes must be reported).
//       Everything else is identical to v2.
export const FORM_VERSION_2026_11_01_V3 = "2026-11-01-v3";
//   v4  v3 plus the Steuer-ID follow-up question (bank.tax_id_other_employer, mandatory Ja/Nein
//       right after bank.tax_id) and clearer employment wording: "Aktuelle Nebenbeschäftigung"
//       (heading and question) and the days question of the Kurzfristige Beschäftigung.
//       Everything else is identical to v3.
export const FORM_VERSION_2026_11_05_V4 = "2026-11-05-v4";

//   v5  v4 plus the Standort option "Hamburg". Wording and declarations are unchanged.
export const FORM_VERSION_2026_12_04_V5 = "2026-12-04-v5";

/** The version the applicant UI renders and the submission records. */
export const ONBOARDING_FORM_VERSION = FORM_VERSION_2026_12_04_V5;

export type CatalogOption = { value: string; label: string };

export type CatalogRule =
  | { field: string; eq: string | boolean }
  | { field: string; in: string[] }
  | { field: string; answered: boolean }
  | { all: CatalogRule[] }
  | { any: CatalogRule[] };

export type CatalogField = {
  id: string;
  label: string;
  type: "text" | "date" | "timestamp" | "boolean" | "integer" | "enum";
  kind?: "derived";
  required?: boolean;
  hint?: string;
  /** Wording for "nothing recorded" on a field that can legitimately be empty (e.g. a BIC the directory does not publish). */
  empty_label?: string;
  group?: string;
  sensitivity?: "financial" | "identifier";
  source: { table: "applicant" | "profile"; column: string };
  options?: CatalogOption[];
  legacy_options?: CatalogOption[];
  applies_when?: CatalogRule;
};

export type CatalogGroup = { id: string; heading: string; help?: string };

export type CatalogSection = {
  id: string;
  title: string;
  intro?: string;
  groups?: CatalogGroup[];
  fields: CatalogField[];
};

export type CatalogDeclaration = {
  id: string;
  presented_when: "always" | "active_document";
  group_heading?: string;
  group_help?: string;
  wording_plain: string;
  wording_segments: ({ t: string } | { link: string; href: string })[];
};

export type FormCatalog = {
  privacy_notice: { version: string; document_path: string; document_sha256: string };
  evidence_statements: { identity_assurance: string; inferred_marker: string };
  document_labels: Record<string, string>;
  sections: CatalogSection[];
  declarations: CatalogDeclaration[];
};

// SHA-256 of public/legal/datenschutz/2026-09-04-v1/Datenschutz.pdf, verified
// against the file by the unit tests. Ties the acknowledgement to that exact
// document.
export const PRIVACY_NOTICE_DOCUMENT_SHA256_2026_09_04_V1 =
  "ea050e19784a3d8377dccf801dd4040d6626144a64a015568cd1fe050e303337";

const PRIVACY_DOCUMENT_PATH = "/legal/datenschutz/2026-09-04-v1/Datenschutz.pdf";

const yesNoQuestion = (
  id: string,
  label: string,
  column: string,
  group: string,
  extra: Partial<CatalogField> = {},
): CatalogField => ({
  id,
  group,
  label,
  type: "boolean",
  required: true,
  source: { table: "profile", column },
  ...extra,
});

export const FORM_CATALOG_2026_10_26_V1: FormCatalog = {
  privacy_notice: {
    version: "2026-09-04-v1",
    document_path: PRIVACY_DOCUMENT_PATH,
    document_sha256: PRIVACY_NOTICE_DOCUMENT_SHA256_2026_09_04_V1,
  },
  evidence_statements: {
    identity_assurance:
      "Der Zugang erfolgte über einen persönlichen Link bzw. eine Sitzung. Dies ist keine Identitätsprüfung.",
    inferred_marker: "abgeleitet",
  },
  document_labels: {
    residence_permit: "Aufenthaltstitel",
    work_permit: "Arbeitserlaubnis",
    school_certificate: "Schulbescheinigung",
    university_enrollment_certificate: "Immatrikulationsbescheinigung",
    infection_protection_instruction: "Infektionsschutzbelehrung",
  },
  sections: [
    {
      id: "registration",
      title: "Registrierung",
      fields: [
        {
          id: "registration.email",
          label: "E-Mail-Adresse",
          type: "text",
          required: true,
          source: { table: "applicant", column: "email" },
        },
        {
          // The /start form requires a phone number, but an applicant created by the Zvoove import never
          // used that form (their contact data came from Zvoove, possibly without a phone), and the
          // submit RPC has never required applicants.phone. Recording "not answered" is truthful;
          // failing the submission would be a regression.
          id: "registration.phone",
          label: "Telefonnummer",
          type: "text",
          required: false,
          source: { table: "applicant", column: "phone" },
        },
      ],
    },
    {
      id: "personal_data",
      title: "Persönliche Angaben",
      fields: [
        {
          id: "personal.salutation",
          label: "Anrede",
          type: "enum",
          required: true,
          source: { table: "profile", column: "salutation" },
          options: [
            { value: "Herr", label: "Herr" },
            { value: "Frau", label: "Frau" },
          ],
        },
        { id: "personal.first_name", label: "Vorname", type: "text", required: true, source: { table: "profile", column: "first_name" } },
        { id: "personal.last_name", label: "Nachname", type: "text", required: true, source: { table: "profile", column: "last_name" } },
        { id: "personal.date_of_birth", label: "Geburtsdatum", type: "date", required: true, source: { table: "profile", column: "date_of_birth" } },
        { id: "personal.place_of_birth", label: "Geburtsort", type: "text", required: true, source: { table: "profile", column: "place_of_birth" } },
        { id: "personal.country_of_birth", label: "Geburtsland", type: "text", required: true, source: { table: "profile", column: "country_of_birth" } },
        { id: "personal.nationality", label: "Staatsangehörigkeit", type: "text", required: true, source: { table: "profile", column: "nationality" } },
        {
          id: "personal.gender",
          label: "Geschlecht",
          type: "enum",
          required: true,
          source: { table: "profile", column: "gender" },
          options: [
            { value: "Männlich", label: "Männlich" },
            { value: "Weiblich", label: "Weiblich" },
            { value: "Divers", label: "Divers" },
            { value: "Keine Angabe", label: "Keine Angabe" },
          ],
        },
        {
          id: "personal.marital_status",
          label: "Familienstand",
          type: "enum",
          required: true,
          source: { table: "profile", column: "marital_status" },
          options: [
            { value: "Ledig", label: "Ledig / Sonstiges" },
            { value: "Verheiratet", label: "Verheiratet" },
          ],
          legacy_options: [{ value: "Geschieden", label: "Geschieden" }],
        },
        {
          id: "personal.branch",
          label: "Standort",
          type: "enum",
          required: true,
          source: { table: "profile", column: "branch" },
          options: [
            { value: "Mannheim", label: "Mannheim" },
            { value: "Hannover", label: "Hannover" },
            { value: "Stuttgart", label: "Stuttgart" },
            { value: "Frankfurt", label: "Frankfurt" },
            { value: "Berlin", label: "Berlin" },
          ],
        },
      ],
    },
    {
      id: "address_contact",
      title: "Adresse und Kontakt",
      fields: [
        { id: "address.street", label: "Straße", type: "text", required: true, source: { table: "profile", column: "street" } },
        { id: "address.house_number", label: "Hausnummer", type: "text", required: true, source: { table: "profile", column: "house_number" } },
        { id: "address.addition", label: "Adresszusatz", type: "text", required: false, source: { table: "profile", column: "address_addition" } },
        { id: "address.postal_code", label: "Postleitzahl", type: "text", required: true, source: { table: "profile", column: "postal_code" } },
        { id: "address.city", label: "Stadt", type: "text", required: true, source: { table: "profile", column: "city" } },
        { id: "address.country", label: "Land", type: "text", required: true, source: { table: "profile", column: "country" } },
        { id: "address.contact_phone", label: "Telefonnummer", type: "text", required: true, source: { table: "profile", column: "contact_phone" } },
      ],
    },
    {
      id: "employment",
      title: "Beschäftigungsangaben",
      intro:
        "Ihre aktuelle Haupttätigkeit – zum Beispiel Hauptbeschäftigung, Werkstudent, Studium oder Ausbildung.",
      groups: [
        {
          id: "secondary",
          heading: "Nebenbeschäftigung",
          help: "Eine zusätzliche Beschäftigung, die Sie derzeit neben Ihrer aktuellen Tätigkeit ausüben.",
        },
        {
          id: "prior_agency",
          heading: "Vorbeschäftigung über einen Personaldienstleister",
          help: "Maßgeblich ist der Zeitraum der letzten 18 Monate, also seit dem {window_start}.",
        },
        {
          id: "short_term",
          heading: "Kurzfristige Beschäftigung im Jahr {year}",
          help: "Unabhängig von Ihrer Angabe zur Nebenbeschäftigung: Gemeint sind alle kurzfristigen Beschäftigungen im Kalenderjahr {year}, auch bereits beendete.",
        },
      ],
      fields: [
        {
          id: "employment.current_status",
          label: "Aktueller Status",
          type: "enum",
          required: true,
          source: { table: "profile", column: "current_status" },
          options: [
            { value: "school_student", label: "Schüler/in" },
            { value: "university_student", label: "Student/in" },
            { value: "apprentice", label: "Auszubildende/r" },
            { value: "employed", label: "Hauptbeschäftigung" },
            { value: "working_student", label: "Werkstudent" },
            { value: "job_seeking", label: "Arbeitssuchend" },
            { value: "other", label: "Sonstiges" },
          ],
        },
        {
          id: "employment.other_status",
          label: "Sonstiger Status",
          type: "text",
          required: true,
          source: { table: "profile", column: "other_current_status" },
          applies_when: { field: "employment.current_status", eq: "other" },
        },
        {
          id: "employment.current_employer",
          label: "Name des Arbeitgebers",
          type: "text",
          required: true,
          source: { table: "profile", column: "current_employer_name" },
          applies_when: { field: "employment.current_status", in: ["employed", "working_student"] },
        },
        {
          id: "employment.current_employment_type",
          label: "Beschäftigungsumfang",
          type: "enum",
          required: true,
          source: { table: "profile", column: "current_employment_type" },
          applies_when: { field: "employment.current_status", eq: "employed" },
          options: [
            { value: "full_time", label: "Vollzeit" },
            { value: "part_time", label: "Teilzeit" },
          ],
        },
        {
          id: "employment.apprenticeship_company",
          label: "Name des Ausbildungsbetriebs",
          type: "text",
          required: true,
          source: { table: "profile", column: "apprenticeship_company_name" },
          applies_when: { field: "employment.current_status", eq: "apprentice" },
        },
        {
          id: "employment.desired_start_date",
          label: "Frühestmöglicher Eintrittstermin",
          type: "date",
          required: false,
          source: { table: "profile", column: "desired_start_date" },
        },
        yesNoQuestion(
          "employment.has_secondary",
          "Sind Sie bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung aus?",
          "has_secondary_employment",
          "secondary",
        ),
        {
          id: "employment.secondary_type",
          group: "secondary",
          label: "Art der bestehenden Beschäftigung",
          type: "enum",
          required: true,
          source: { table: "profile", column: "secondary_employment_type" },
          applies_when: { field: "employment.has_secondary", eq: true },
          options: [
            { value: "mini_job", label: "Minijob" },
            { value: "short_term", label: "Kurzfristige Beschäftigung" },
            { value: "part_time", label: "Teilzeit" },
            { value: "other", label: "Sonstiges" },
          ],
          legacy_options: [{ value: "full_time", label: "Vollzeit" }],
        },
        {
          id: "employment.secondary_other",
          group: "secondary",
          label: "Sonstige Beschäftigungsart",
          type: "text",
          required: true,
          source: { table: "profile", column: "secondary_employment_other" },
          applies_when: {
            all: [
              { field: "employment.has_secondary", eq: true },
              { field: "employment.secondary_type", eq: "other" },
            ],
          },
        },
        {
          id: "employment.secondary_employer",
          group: "secondary",
          label: "Name des Arbeitgebers / Ausbildungsbetriebs",
          type: "text",
          required: true,
          source: { table: "profile", column: "secondary_employer_name" },
          applies_when: {
            all: [
              { field: "employment.has_secondary", eq: true },
              { field: "employment.secondary_type", answered: true },
            ],
          },
        },
        yesNoQuestion(
          "employment.had_agency",
          "Waren Sie in den letzten 18 Monaten über ein Personaldienstleistungsunternehmen (Zeitarbeit) beschäftigt?",
          "had_temp_agency_employment_18m",
          "prior_agency",
        ),
        {
          id: "employment.agency_name",
          group: "prior_agency",
          label: "Name des Personaldienstleistungsunternehmens",
          type: "text",
          required: true,
          source: { table: "profile", column: "prior_agency_employer_name" },
          applies_when: { field: "employment.had_agency", eq: true },
        },
        {
          id: "employment.agency_from",
          group: "prior_agency",
          label: "Beschäftigt von",
          type: "date",
          required: true,
          source: { table: "profile", column: "prior_agency_from" },
          applies_when: { field: "employment.had_agency", eq: true },
        },
        {
          id: "employment.agency_to",
          group: "prior_agency",
          label: "Beschäftigt bis",
          type: "date",
          required: true,
          source: { table: "profile", column: "prior_agency_to" },
          applies_when: { field: "employment.had_agency", eq: true },
        },
        {
          id: "employment.agency_client",
          group: "prior_agency",
          label: "Kunde / Einsatzbetrieb",
          type: "text",
          required: true,
          source: { table: "profile", column: "prior_agency_client_name" },
          applies_when: { field: "employment.had_agency", eq: true },
        },
        yesNoQuestion(
          "employment.had_short_term",
          "Waren Sie im Jahr {year} bereits kurzfristig beschäftigt?",
          "had_short_term_employment_this_year",
          "short_term",
        ),
        {
          id: "employment.short_term_days",
          group: "short_term",
          label: "Anzahl der Tage im Jahr {year}",
          type: "integer",
          required: true,
          source: { table: "profile", column: "short_term_employment_days" },
          applies_when: { field: "employment.had_short_term", eq: true },
        },
      ],
    },
    {
      id: "bank_tax",
      title: "Bank- und Steuerangaben",
      fields: [
        { id: "bank.account_holder", label: "Kontoinhaber", type: "text", required: true, source: { table: "profile", column: "account_holder" } },
        { id: "bank.iban", label: "IBAN", type: "text", required: true, sensitivity: "financial", source: { table: "profile", column: "iban" } },
        { id: "bank.tax_id", label: "Steuer-ID", type: "text", required: false, sensitivity: "identifier", source: { table: "profile", column: "tax_id" } },
        {
          id: "bank.social_security_number",
          label: "Sozialversicherungsnummer",
          hint: "Optional. Die 12-stellige Nummer finden Sie z. B. auf Ihrem Sozialversicherungsausweis.",
          type: "text",
          required: false,
          sensitivity: "identifier",
          source: { table: "profile", column: "social_security_number" },
        },
      ],
    },
    {
      id: "additional_info",
      title: "Weitere Angaben",
      groups: [
        { id: "insurance", heading: "Krankenversicherung" },
        { id: "permits", heading: "Aufenthalts- und Arbeitserlaubnis" },
      ],
      fields: [
        {
          id: "additional.insurance_type",
          group: "insurance",
          label: "Versicherungsart",
          type: "enum",
          required: true,
          source: { table: "profile", column: "insurance_type" },
          options: [
            { value: "gesetzlich", label: "Gesetzlich versichert" },
            { value: "privat", label: "Privat versichert" },
          ],
        },
        {
          id: "additional.insurance_status",
          group: "insurance",
          label: "Versicherungsstatus",
          type: "enum",
          required: true,
          source: { table: "profile", column: "insurance_status" },
          options: [
            { value: "self", label: "Selbst versichert" },
            { value: "family", label: "Familienversichert" },
          ],
        },
        {
          id: "additional.provider_name",
          group: "insurance",
          label: "Name der Krankenkasse",
          type: "text",
          required: true,
          source: { table: "profile", column: "provider_name" },
        },
        {
          id: "additional.is_eu_citizen",
          kind: "derived",
          label: "EU-Staatsangehörigkeit (aus der Staatsangehörigkeit abgeleitet, nicht erfragt)",
          type: "boolean",
          source: { table: "profile", column: "is_eu_citizen" },
        },
        {
          id: "additional.residence_permit_valid_until",
          group: "permits",
          label: "Aufenthaltstitel gültig bis",
          type: "date",
          required: false,
          source: { table: "profile", column: "residence_permit_valid_until" },
          applies_when: { field: "additional.is_eu_citizen", eq: false },
        },
        {
          id: "additional.work_permit_valid_until",
          group: "permits",
          label: "Arbeitserlaubnis gültig bis",
          type: "date",
          required: false,
          source: { table: "profile", column: "work_permit_valid_until" },
          applies_when: { field: "additional.is_eu_citizen", eq: false },
        },
      ],
    },
  ],
  declarations: [
    {
      id: "declaration.information_correct",
      presented_when: "always",
      wording_plain: "Ich bestätige, dass meine Angaben vollständig und richtig sind.",
      wording_segments: [{ t: "Ich bestätige, dass meine Angaben vollständig und richtig sind." }],
    },
    {
      id: "declaration.document_authenticity",
      presented_when: "active_document",
      wording_plain:
        "Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind.",
      wording_segments: [
        {
          t: "Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind.",
        },
      ],
    },
    {
      id: "declaration.privacy_notice",
      presented_when: "always",
      group_heading: "Datenschutz",
      group_help: "Bitte lies und bestätige die folgende Erklärung.",
      wording_plain:
        "Ich habe die Datenschutzerklärung gemäß DSGVO gelesen und stimme der Verarbeitung meiner personenbezogenen Daten zu.",
      wording_segments: [
        { t: "Ich habe die " },
        { link: "Datenschutzerklärung", href: PRIVACY_DOCUMENT_PATH },
        { t: " gemäß DSGVO gelesen und stimme der Verarbeitung meiner personenbezogenen Daten zu." },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------------------
// 2026-10-26-v2: v1 + the bank identification facts (EIN-01C)
// ---------------------------------------------------------------------------------------
// What BANK-02 shows in the bank step ("Bank", "BIC", the not-found and foreign-IBAN notices)
// as recorded facts, distinguishing four situations:
//   identified       lookup_status = identified: bank code, name and BIC (or "Nicht
//                    veröffentlicht" when the directory publishes no BIC)
//   bank not found   lookup_status = not_found
//   not applicable   lookup_status = not_applicable (non-German IBAN)
//   not recorded     lookup_status absent: no identification is stored (nothing is invented
//                    and nothing is looked up later)
// Every value is COPIED from the stored identification of the submitted IBAN, together with
// the directory edition, source, time and origin it was determined with. The origin only
// states how the identification came to be; it never claims the applicant read it.

const BANK_LOOKUP_IDENTIFIED: CatalogRule = { field: "bank.lookup_status", eq: "identified" };
const BANK_LOOKUP_RECORDED: CatalogRule = { field: "bank.lookup_status", answered: true };

const BANK_IDENTIFICATION_FIELDS: CatalogField[] = [
  {
    id: "bank.lookup_status",
    kind: "derived",
    label: "Bankermittlung (automatisch aus der IBAN ermittelt, nicht erfragt)",
    type: "enum",
    source: { table: "profile", column: "bank_lookup_status" },
    options: [
      { value: "identified", label: "Bank erkannt" },
      { value: "not_found", label: "Bank nicht automatisch erkannt" },
      { value: "not_applicable", label: "Nicht ermittelt (nur für deutsche IBANs)" },
    ],
    empty_label: "nicht erfasst",
  },
  {
    id: "bank.bank_code",
    kind: "derived",
    label: "Bankleitzahl",
    type: "text",
    source: { table: "profile", column: "bank_code" },
    applies_when: BANK_LOOKUP_IDENTIFIED,
  },
  {
    id: "bank.bank_name",
    kind: "derived",
    label: "Bank",
    type: "text",
    source: { table: "profile", column: "bank_name" },
    applies_when: BANK_LOOKUP_IDENTIFIED,
  },
  {
    id: "bank.bic",
    kind: "derived",
    label: "BIC",
    type: "text",
    source: { table: "profile", column: "bic" },
    applies_when: BANK_LOOKUP_IDENTIFIED,
    empty_label: "Nicht veröffentlicht",
  },
  {
    id: "bank.lookup_source",
    kind: "derived",
    label: "Quelle der Bankermittlung",
    type: "enum",
    source: { table: "profile", column: "bank_lookup_source" },
    applies_when: BANK_LOOKUP_RECORDED,
    options: [{ value: "bundesbank_blz", label: "Deutsche Bundesbank, Bankleitzahlendatei" }],
  },
  {
    id: "bank.directory_version",
    kind: "derived",
    label: "Stand des Bankverzeichnisses (gültig ab)",
    type: "text",
    source: { table: "profile", column: "bank_directory_version" },
    applies_when: BANK_LOOKUP_RECORDED,
  },
  {
    id: "bank.identified_at",
    kind: "derived",
    label: "Bank ermittelt am",
    type: "timestamp",
    source: { table: "profile", column: "bank_identified_at" },
    applies_when: BANK_LOOKUP_RECORDED,
  },
  {
    id: "bank.identification_origin",
    kind: "derived",
    label: "Art der Ermittlung",
    type: "enum",
    source: { table: "profile", column: "bank_identification_origin" },
    applies_when: BANK_LOOKUP_RECORDED,
    options: [
      // Approved technical labels (provenance only, never proof that the applicant read the value).
      { value: "applicant_step", label: "Beim Speichern der Bankangaben ermittelt" },
      { value: "derived_at_submission", label: "Bei der Einreichung aus der gespeicherten IBAN ermittelt" },
    ],
    empty_label: "nicht erfasst",
  },
];

function buildCatalogV2(): FormCatalog {
  const catalog = structuredClone(FORM_CATALOG_2026_10_26_V1);
  const bankSection = catalog.sections.find((section) => section.id === "bank_tax");
  const ibanIndex = bankSection?.fields.findIndex((field) => field.id === "bank.iban") ?? -1;
  if (!bankSection || ibanIndex < 0) {
    throw new Error("form catalog v1 has no bank.iban field to attach the bank identification to");
  }
  bankSection.fields.splice(ibanIndex + 1, 0, ...BANK_IDENTIFICATION_FIELDS);
  return catalog;
}

export const FORM_CATALOG_2026_10_26_V2: FormCatalog = buildCatalogV2();

export const INFORMATION_CORRECT_WORDING_V3 =
  "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden.";

function buildCatalogV3(): FormCatalog {
  const catalog = structuredClone(FORM_CATALOG_2026_10_26_V2);
  const declaration = catalog.declarations.find((entry) => entry.id === "declaration.information_correct");
  if (!declaration) {
    throw new Error("form catalog v2 has no declaration.information_correct to reword");
  }
  declaration.wording_plain = INFORMATION_CORRECT_WORDING_V3;
  declaration.wording_segments = [{ t: INFORMATION_CORRECT_WORDING_V3 }];
  return catalog;
}

export const FORM_CATALOG_2026_11_01_V3: FormCatalog = buildCatalogV3();

export const TAX_ID_OTHER_EMPLOYER_QUESTION_V4 =
  "Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben und werden darüber abgerechnet?";
export const HAS_SECONDARY_QUESTION_V4 = "Üben Sie aktuell eine Nebenbeschäftigung aus?";
export const SHORT_TERM_DAYS_QUESTION_V4 = "Wie viele Tage waren Sie im Jahr {year} bereits kurzfristig beschäftigt?";

function buildCatalogV4(): FormCatalog {
  const catalog = structuredClone(FORM_CATALOG_2026_11_01_V3);
  const fieldById = (id: string): CatalogField => {
    const found = catalog.sections.flatMap((section) => section.fields).find((field) => field.id === id);
    if (!found) throw new Error(`form catalog v3 has no ${id} field to change`);
    return found;
  };

  const employment = catalog.sections.find((section) => section.id === "employment");
  const secondaryGroup = employment?.groups?.find((group) => group.id === "secondary");
  if (!secondaryGroup) throw new Error("form catalog v3 has no employment group 'secondary'");
  secondaryGroup.heading = "Aktuelle Nebenbeschäftigung";
  fieldById("employment.has_secondary").label = HAS_SECONDARY_QUESTION_V4;
  fieldById("employment.short_term_days").label = SHORT_TERM_DAYS_QUESTION_V4;

  const bankSection = catalog.sections.find((section) => section.id === "bank_tax");
  const taxIdIndex = bankSection?.fields.findIndex((field) => field.id === "bank.tax_id") ?? -1;
  if (!bankSection || taxIdIndex < 0) throw new Error("form catalog v3 has no bank.tax_id field to follow");
  bankSection.fields.splice(taxIdIndex + 1, 0, {
    id: "bank.tax_id_other_employer",
    label: TAX_ID_OTHER_EMPLOYER_QUESTION_V4,
    type: "boolean",
    required: true,
    source: { table: "profile", column: "tax_id_provided_to_other_employer" },
  });
  return catalog;
}

export const FORM_CATALOG_2026_11_05_V4: FormCatalog = buildCatalogV4();

function buildCatalogV5(): FormCatalog {
  const catalog = structuredClone(FORM_CATALOG_2026_11_05_V4);
  const branch = catalog.sections.flatMap((section) => section.fields).find((field) => field.id === "personal.branch");
  if (!branch?.options) throw new Error("form catalog v4 has no personal.branch options to extend");
  branch.options.push({ value: "Hamburg", label: "Hamburg" });
  return catalog;
}

export const FORM_CATALOG_2026_12_04_V5: FormCatalog = buildCatalogV5();

/** The catalog the applicant UI renders and the submission records. */
export const CURRENT_FORM_CATALOG: FormCatalog = FORM_CATALOG_2026_12_04_V5;

// Released versions, newest last. The seed migration of each version carries its catalog;
// `legacyBound` marks the version whose wording equals what the first deployed application
// (which cannot confirm a catalog) shows. Exactly one version is legacy-bound.
export const RELEASED_FORM_CATALOGS: { version: string; catalog: FormCatalog; legacyBound: boolean }[] = [
  { version: FORM_VERSION_2026_10_26_V1, catalog: FORM_CATALOG_2026_10_26_V1, legacyBound: true },
  { version: FORM_VERSION_2026_10_26_V2, catalog: FORM_CATALOG_2026_10_26_V2, legacyBound: false },
  { version: FORM_VERSION_2026_11_01_V3, catalog: FORM_CATALOG_2026_11_01_V3, legacyBound: false },
  { version: FORM_VERSION_2026_11_05_V4, catalog: FORM_CATALOG_2026_11_05_V4, legacyBound: false },
  { version: FORM_VERSION_2026_12_04_V5, catalog: FORM_CATALOG_2026_12_04_V5, legacyBound: false },
];
