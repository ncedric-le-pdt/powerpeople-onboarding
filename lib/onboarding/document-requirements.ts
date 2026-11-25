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
// acceptable only because the catalog is small (5 active documents,
// Ticket P1) and currently fixed — see the migration's own header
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
  | { kind: "non_eu_citizen" };

export type DocumentRequirementDefinition = {
  documentType: string;
  label: string;
  description: string;
  isRequired: boolean;
  maxFiles: number;
  condition: DocumentRequirementCondition;
  category: "required" | "optional";
};

// hasResidencePermit/hasWorkPermit removed (UX refinement ticket) —
// residence_permit/work_permit applicability no longer depends on a
// prior yes/no answer, only on isEuCitizen, mirroring
// seed_applicant_document_requirements' own simplified applicability
// rule.
export type DocumentRequirementProfile = {
  currentStatus: string | null;
  isEuCitizen: boolean | null;
};

export const DOCUMENT_TYPE = {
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
//
// identity_document (Ausweis/Pass) was retired by Ticket P1, more strictly
// still: never requested, required, uploaded, opened, or exported to
// Zvoove again, and never shown anywhere in the applicant or Office UI —
// historical rows stay in the database only for audit and later
// retention work. This set mirrors the database's
// public.is_retired_document_type exactly.
export const OBSOLETE_DOCUMENT_TYPE = {
  APPRENTICESHIP_DOCUMENT: "apprenticeship_document",
  CURRICULUM_VITAE: "curriculum_vitae",
  DRIVER_LICENSE: "driver_license",
  CERTIFICATES: "certificates",
  OTHER_DOCUMENT: "other_document",
  IDENTITY_DOCUMENT: "identity_document",
} as const;

export const OBSOLETE_DOCUMENT_TYPES = new Set<string>(
  Object.values(OBSOLETE_DOCUMENT_TYPE),
);

export function isActiveDocumentType(documentType: string): boolean {
  return !OBSOLETE_DOCUMENT_TYPES.has(documentType);
}

// The external Infektionsschutz-Erstbelehrung provider confirmed by the
// product owner. Single source of truth for every place that links to it:
// the link beneath the infection_protection_instruction upload row
// (document-upload-row.tsx) and the missing-document reminder emails
// (lib/email/missing-documents.ts). Not PowerPeople's own service; callers
// must not imply otherwise. Unrelated to the internal Folgebelehrung.
export const INFECTION_PROTECTION_INSTRUCTION_URL =
  "https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung";

export const DOCUMENT_REQUIREMENT_DEFINITIONS: DocumentRequirementDefinition[] = [
  {
    documentType: DOCUMENT_TYPE.RESIDENCE_PERMIT,
    label: "Aufenthaltstitel",
    // UX refinement ticket: no longer gated behind a yes/no question —
    // shown to every non-EU applicant directly, paired with the
    // "Aufenthaltstitel gültig bis" date on the Additional Info step.
    // isRequired/category are "not required"/"optional" (same
    // non-blocking precedent as school_certificate/
    // university_enrollment_certificate below) — only its *visual*
    // classification changes, via isVisuallyRequired, not this flag.
    description:
      "Sie können Ihren Aufenthaltstitel direkt hier hochladen. Sie kann auch später nachgereicht werden.",
    isRequired: false,
    maxFiles: 2,
    condition: { kind: "non_eu_citizen" },
    category: "optional",
  },
  {
    documentType: DOCUMENT_TYPE.WORK_PERMIT,
    label: "Arbeitserlaubnis",
    // Same reasoning as residence_permit above.
    description:
      "Sie können Ihre Arbeitserlaubnis direkt hier hochladen. Sie kann auch später nachgereicht werden.",
    isRequired: false,
    maxFiles: 2,
    condition: { kind: "non_eu_citizen" },
    category: "optional",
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
    case "non_eu_citizen":
      return profile.isEuCitizen === false;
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

// Same idea as EMPLOYMENT_MANAGED_DOCUMENT_TYPES, but for the two
// permit documents (UX refinement ticket): their upload control lives
// inline on the Additional Info step now, not the separate Documents
// page.
export const ADDITIONAL_INFO_MANAGED_DOCUMENT_TYPES = new Set<string>([
  DOCUMENT_TYPE.RESIDENCE_PERMIT,
  DOCUMENT_TYPE.WORK_PERMIT,
]);

// The union of every document type managed inline on some other step
// rather than the standalone Documents page — used by both
// documents/page.tsx's exclusion filter and isVisuallyRequired below,
// so the two "which document types get this cross-cutting treatment"
// questions never drift apart from each other.
export const INLINE_MANAGED_DOCUMENT_TYPES = new Set<string>([
  ...EMPLOYMENT_MANAGED_DOCUMENT_TYPES,
  ...ADDITIONAL_INFO_MANAGED_DOCUMENT_TYPES,
]);

// Ticket 5.13.1 (school/university certificates), extended by the UX
// refinement ticket to the two permit documents: every one of the four
// inline-managed, non-blocking document types is visually classified as
// required (badge, Review grouping) even though the underlying database
// is_required stays false — this is a display-only reclassification,
// deliberately not a completion/blocking one, and the single shared
// "Jetzt hochladen / Später hochladen" choice-gate pattern in
// DocumentUploadRow is gated on this same non-required-but-inline-
// managed condition. Real is_required=true documents (infection_protection_
// instruction) still pass through unchanged via the `|| requirement.isRequired`
// fallback, so every other document type's badge/grouping is
// unaffected. Do not add a document type here to make it functionally
// required — that is exactly what is_required/get_document_completion
// still governs.
export function isVisuallyRequired(requirement: {
  documentType: string;
  isRequired: boolean;
}): boolean {
  return requirement.isRequired || INLINE_MANAGED_DOCUMENT_TYPES.has(requirement.documentType);
}

// P1-B (Nachreichung): the single definition of "this requirement is
// still outstanding" — visually required (see isVisuallyRequired) and
// not satisfied by at least one 'uploaded' or 'verified' document, the
// same satisfaction rule get_document_completion uses. A requirement
// whose only document is 'rejected' or still 'pending_upload' is
// outstanding. Shared by the automatic/manual reminder list
// (reminder-service.ts), the applicant's Review/Documents pages, and
// Office's applicant detail, so all of them agree on what is missing.
export function outstandingDocumentRequirements<
  TRequirement extends { id: string; documentType: string; isRequired: boolean },
>(
  requirements: TRequirement[],
  documents: { requirementId: string | null; status: string }[],
): TRequirement[] {
  return requirements.filter(isVisuallyRequired).filter(
    (requirement) =>
      !documents.some(
        (document) =>
          document.requirementId === requirement.id &&
          (document.status === "uploaded" || document.status === "verified"),
      ),
  );
}

// Mannheim pilot ticket: infection_protection_instruction gets the same
// "Jetzt hochladen / Später hochladen" (here: "Überspringen") choice gate
// as the four non-required types above, even though its own is_required
// stays true — same reasoning as isVisuallyRequired's display-only
// reclassification: this only widens *when the gate shows*, never
// touches is_required/get_document_completion, so submission/completion
// rules are unaffected. Any other required document type would keep
// showing its upload control immediately, no gate.
export function showsSkipUploadChoice(requirement: {
  documentType: string;
  isRequired: boolean;
}): boolean {
  return (
    !requirement.isRequired ||
    requirement.documentType === DOCUMENT_TYPE.INFECTION_PROTECTION_INSTRUCTION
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
