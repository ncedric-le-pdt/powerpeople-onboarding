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

export const ONBOARDING_FORM_VERSION = "2026-10-26-v1";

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
  type: "text" | "date" | "boolean" | "integer" | "enum";
  kind?: "derived";
  required?: boolean;
  hint?: string;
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

// Released versions, newest last. The seed migration of each version carries
// its catalog; `legacyBound` marks the version whose wording equals what the
// already-deployed application (which cannot confirm a catalog) shows.
export const RELEASED_FORM_CATALOGS: { version: string; catalog: FormCatalog; legacyBound: boolean }[] = [
  { version: ONBOARDING_FORM_VERSION, catalog: FORM_CATALOG_2026_10_26_V1, legacyBound: true },
];
