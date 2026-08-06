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
// acceptable only because the catalog is small (6 active documents,
// Ticket 5.11.8) and currently fixed — see the migration's own header
// comment for the office-editable-catalog alternative that was
// considered and rejected for this ticket.
//
// Do not access the database from this file.

export type DocumentRequirementCondition =
  | { kind: "always" }
  | {
      kind: "current_status";
      value: "school_student" | "university_student" | "apprentice";
    }
  | { kind: "eu_citizen" }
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
  INFECTION_PROTECTION_INSTRUCTION: "infection_protection_instruction",
} as const;

// Obsolete document types (Ticket 5.11.8) — removed from the active
// catalog/flow entirely: no longer seeded, never shown in Documents,
// excluded from completion. Their string values are kept here (not
// deleted) purely so historical applicant_document_requirements/
// applicant_documents rows using these document_type values can still
// be read/typed generically — "remove" means stop future seeding and
// active display, never hard-delete existing data. Do not add a
// definition for any of these to DOCUMENT_REQUIREMENT_DEFINITIONS.
export const OBSOLETE_DOCUMENT_TYPE = {
  APPRENTICESHIP_DOCUMENT: "apprenticeship_document",
  CURRICULUM_VITAE: "curriculum_vitae",
  DRIVER_LICENSE: "driver_license",
  CERTIFICATES: "certificates",
  OTHER_DOCUMENT: "other_document",
} as const;

export const OBSOLETE_DOCUMENT_TYPES = new Set<string>(
  Object.values(OBSOLETE_DOCUMENT_TYPE),
);

export function isActiveDocumentType(documentType: string): boolean {
  return !OBSOLETE_DOCUMENT_TYPES.has(documentType);
}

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
    // EU-only (Ticket 5.11.6B) — mirrors seed_applicant_document_
    // requirements' identity_document row exactly ($2 = true, i.e.
    // v_is_eu_citizen = true). A non-EU or not-yet-determined (null)
    // applicant does not receive this requirement; non-EU applicants
    // are never asked to upload a passport as a replacement for it.
    condition: { kind: "eu_citizen" },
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
    // Ticket 5.11.4: uploaded directly on the Employment step rather
    // than the Documents page — this exact wording is also what
    // DocumentUploadRow renders as the upload's supporting text there,
    // since Review's own document summary never renders `description`
    // (only the label), so there is no other consumer to keep in sync.
    // isRequired/category stay "not required"/"optional" (Ticket
    // 5.13.1): this document must never block saving, advancing, or
    // final submission — only its *visual* classification changes, via
    // isVisuallyRequired below, not this underlying flag.
    description:
      "Sie können Ihre Schulbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.",
    isRequired: false,
    maxFiles: 1,
    condition: { kind: "current_status", value: "school_student" },
    category: "optional",
  },
  {
    documentType: DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
    label: "Immatrikulationsbescheinigung",
    // Ticket 5.11.4/5.13.1: same reasoning as school_certificate above.
    description:
      "Sie können Ihre Immatrikulationsbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.",
    isRequired: false,
    maxFiles: 1,
    condition: { kind: "current_status", value: "university_student" },
    category: "optional",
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
    case "eu_citizen":
      return profile.isEuCitizen === true;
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

// Document types whose upload control moved from the Documents page to
// the Employment step (Ticket 5.11.4). They remain in the canonical
// catalog above unchanged in every other respect — Employment still
// needs their seeded requirement rows, and Review's document summary
// still needs to display them when currently applicable (Review is
// deliberately not filtered by this set; only the Documents page is —
// see documents/page.tsx). The single shared constant exists so the
// Documents-page filter and any future consumer never duplicate these
// two string literals.
export const EMPLOYMENT_MANAGED_DOCUMENT_TYPES = new Set<string>([
  DOCUMENT_TYPE.SCHOOL_CERTIFICATE,
  DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE,
]);

// Ticket 5.13.1: school_certificate/university_enrollment_certificate
// are visually classified as required (badge, Review grouping) even
// though the underlying database is_required stays false — this is a
// display-only reclassification, deliberately not a completion/
// blocking one. Real is_required=true documents (identity_document
// etc.) still pass through unchanged via the `|| requirement.isRequired`
// fallback, so every other document type's badge/grouping is
// unaffected. Do not add a document type here to make it functionally
// required — that is exactly what is_required/get_document_completion
// still governs.
export function isVisuallyRequired(requirement: {
  documentType: string;
  isRequired: boolean;
}): boolean {
  return (
    requirement.isRequired || EMPLOYMENT_MANAGED_DOCUMENT_TYPES.has(requirement.documentType)
  );
}

// Maps an applicant's current_status to the one certificate document
// type Employment manages for it, or null when no certificate upload
// applies. Single source of truth for this status → document-type
// mapping — both the Employment page loader and EmploymentForm's
// client-side conditional rendering call this instead of duplicating
// the two string comparisons.
export function certificateDocumentTypeForStatus(
  currentStatus: string | null,
): string | null {
  if (currentStatus === "school_student") {
    return DOCUMENT_TYPE.SCHOOL_CERTIFICATE;
  }
  if (currentStatus === "university_student") {
    return DOCUMENT_TYPE.UNIVERSITY_ENROLLMENT_CERTIFICATE;
  }
  return null;
}
