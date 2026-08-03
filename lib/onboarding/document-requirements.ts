// Canonical application-level catalog of document requirements (Ticket
// 5.8.3). This is a deliberately parallel definition to the SQL
// applicability rules in
// supabase/migrations/*_document_requirement_seeding.sql's
// seed_applicant_document_requirements RPC — the database is the source
// of truth for which requirement rows actually exist for an applicant,
// this file is the source of truth for German labels/descriptions and
// for deriving the same applicability decisions on the client (e.g. for
// display or tests) without a database round trip. The two are kept in
// sync by hand; there is no shared runtime source because a PL/pgSQL
// function cannot import a TypeScript module. This duplication is
// acceptable only because the catalog is small (11 documents) and
// currently fixed — see the migration's own header comment for the
// office-editable-catalog alternative that was considered and rejected
// for this ticket.
//
// Do not access the database from this file.

export type DocumentRequirementCondition =
  | { kind: "always" }
  | {
      kind: "current_status";
      value: "school_student" | "university_student" | "apprentice";
    }
  | { kind: "non_eu_with_residence_permit" }
  | { kind: "non_eu_with_work_permit" };

export type DocumentRequirementDefinition = {
  documentType: string;
  label: string;
  description: string;
  isRequired: boolean;
  maxFiles: number;
  condition: DocumentRequirementCondition;
  category: "required" | "optional";
};

export type DocumentRequirementProfile = {
  currentStatus: string | null;
  isEuCitizen: boolean | null;
  hasResidencePermit: boolean | null;
  hasWorkPermit: boolean | null;
};

export const DOCUMENT_TYPE = {
  IDENTITY_DOCUMENT: "identity_document",
  RESIDENCE_PERMIT: "residence_permit",
  WORK_PERMIT: "work_permit",
  SCHOOL_CERTIFICATE: "school_certificate",
  UNIVERSITY_ENROLLMENT_CERTIFICATE: "university_enrollment_certificate",
  APPRENTICESHIP_DOCUMENT: "apprenticeship_document",
  INFECTION_PROTECTION_INSTRUCTION: "infection_protection_instruction",
  CURRICULUM_VITAE: "curriculum_vitae",
  DRIVER_LICENSE: "driver_license",
  CERTIFICATES: "certificates",
  OTHER_DOCUMENT: "other_document",
} as const;

// infection_protection_instruction's future UI must show a link beneath
// this requirement where the applicant can complete the
// Infektionsschutzbelehrung. The final external URL is not yet provided
// by the product owner, so no URL is stored or hardcoded here — a future
// ticket adds it once confirmed.
export const DOCUMENT_REQUIREMENT_DEFINITIONS: DocumentRequirementDefinition[] = [
  {
    documentType: DOCUMENT_TYPE.IDENTITY_DOCUMENT,
    label: "Ausweisdokument",
    description: "Personalausweis oder Reisepass.",
    isRequired: true,
    maxFiles: 2,
    condition: { kind: "always" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.RESIDENCE_PERMIT,
    label: "Aufenthaltstitel",
    description: "Vorder- und Rückseite des gültigen Aufenthaltstitels.",
    isRequired: true,
    maxFiles: 2,
    condition: { kind: "non_eu_with_residence_permit" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.WORK_PERMIT,
    label: "Arbeitserlaubnis",
    description: "Nachweis der gültigen Arbeitserlaubnis.",
    isRequired: true,
    maxFiles: 2,
    condition: { kind: "non_eu_with_work_permit" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.SCHOOL_CERTIFICATE,
    label: "Schulbescheinigung",
    description: "Aktuelle Schulbescheinigung.",
    isRequired: true,
    maxFiles: 1,
    condition: { kind: "current_status", value: "school_student" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
    label: "Immatrikulationsbescheinigung",
    description: "Aktuelle Immatrikulationsbescheinigung.",
    isRequired: true,
    maxFiles: 1,
    condition: { kind: "current_status", value: "university_student" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.APPRENTICESHIP_DOCUMENT,
    label: "Ausbildungsnachweis",
    description: "Nachweis über die aktuelle Ausbildung.",
    isRequired: true,
    maxFiles: 1,
    condition: { kind: "current_status", value: "apprentice" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION,
    label: "Infektionsschutzbelehrung",
    description: "Nachweis über die Belehrung nach dem Infektionsschutzgesetz.",
    isRequired: true,
    maxFiles: 1,
    condition: { kind: "always" },
    category: "required",
  },
  {
    documentType: DOCUMENT_TYPE.CURRICULUM_VITAE,
    label: "Lebenslauf",
    description: "Aktueller Lebenslauf.",
    isRequired: false,
    maxFiles: 1,
    condition: { kind: "always" },
    category: "optional",
  },
  {
    documentType: DOCUMENT_TYPE.DRIVER_LICENSE,
    label: "Führerschein",
    description: "Vorder- und Rückseite des Führerscheins.",
    isRequired: false,
    maxFiles: 2,
    condition: { kind: "always" },
    category: "optional",
  },
  {
    documentType: DOCUMENT_TYPE.CERTIFICATES,
    label: "Zeugnisse",
    description: "Arbeits-, Schul-, Ausbildungs- oder sonstige relevante Zeugnisse.",
    isRequired: false,
    maxFiles: 10,
    condition: { kind: "always" },
    category: "optional",
  },
  {
    documentType: DOCUMENT_TYPE.OTHER_DOCUMENT,
    label: "Sonstige Unterlagen",
    description: "Weitere freiwillige Unterlagen.",
    isRequired: false,
    maxFiles: 10,
    condition: { kind: "always" },
    category: "optional",
  },
];

function conditionApplies(
  condition: DocumentRequirementCondition,
  profile: DocumentRequirementProfile,
): boolean {
  switch (condition.kind) {
    case "always":
      return true;
    case "current_status":
      return profile.currentStatus === condition.value;
    case "non_eu_with_residence_permit":
      return profile.isEuCitizen === false && profile.hasResidencePermit === true;
    case "non_eu_with_work_permit":
      return profile.isEuCitizen === false && profile.hasWorkPermit === true;
  }
}

export function deriveApplicableDocumentRequirements(
  profile: DocumentRequirementProfile,
): DocumentRequirementDefinition[] {
  return DOCUMENT_REQUIREMENT_DEFINITIONS.filter((definition) =>
    conditionApplies(definition.condition, profile),
  );
}
