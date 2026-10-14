// Ticket T11 — final, business-confirmed PP document_type -> Zvoove
// Kontakt-type routing table. Business-confirmed mappings only; never
// invented. SB ("Serienbrief") is deliberately excluded — confirmed
// unrelated to any PP document type.
//
// AE/IS/GB are evidence-backed (live Kontakt subjects observed against a
// real historical candidate).
//
// identity_document (formerly PA, temporarily overridden to AE by Ticket
// T11.4) has no route since Ticket P1: the type is retired and must never
// be sent to Zvoove again. document-eligibility.ts already drops every
// retired type before routing (which also covers the employee side, where
// employeeDocumentRouteFor has no table); this table simply no longer
// knows it either.
export const CANDIDATE_DOCUMENT_ROUTE = {
  residence_permit: "AE",
  work_permit: "AE",
  university_enrollment_certificate: "IS",
  school_certificate: "IS",
  infection_protection_instruction: "GB",
} as const;

export type CandidateKontaktType = (typeof CANDIDATE_DOCUMENT_ROUTE)[keyof typeof CANDIDATE_DOCUMENT_ROUTE];

/**
 * Resolves a PP document_type to its Zvoove Kontakt type code, or null
 * for any document type with no confirmed route (e.g. an obsolete or
 * retired document type, or any future PP document type not yet mapped) —
 * the orchestrator must treat null as "nothing to export for this
 * document", never as an error, and never as a block on an
 * otherwise-eligible document.
 */
export function candidateKontaktTypeFor(documentType: string): CandidateKontaktType | null {
  return (CANDIDATE_DOCUMENT_ROUTE as Record<string, CandidateKontaktType | undefined>)[documentType] ?? null;
}

/**
 * Employees have no Kontakt concept at all (Ticket T11 architecture
 * report, section on the employee adapter) — there is no shared-bucket
 * grouping to route through (unlike AE/IS on the candidate side). The
 * PP document_type itself is used directly as the employee-side "logical
 * document route" stored in applicant_zvoove_document_exports.document_route,
 * so every document type this ticket ever exports has SOME non-empty
 * route value regardless of resolved resource type.
 */
export function employeeDocumentRouteFor(documentType: string): string {
  return documentType;
}

/**
 * The Einreichungsnachweis is a system-generated document, not an applicant-uploaded one, so it is
 * deliberately NOT part of CANDIDATE_DOCUMENT_ROUTE (that table maps applicant document types and
 * stays exactly as business-confirmed). Its intended Zvoove classification is Kontakt type PE with
 * subject PE; the adapter already uses the Kontakt type as the subject. This mapping is NOT yet
 * verified against the tenant: see receipt-export-gate.ts.
 */
export const RECEIPT_KONTAKT_TYPE = "PE" as const;
export type ReceiptKontaktType = typeof RECEIPT_KONTAKT_TYPE;

/** Every Kontakt type the candidate adapter may create or reuse. */
export type AnyKontaktType = CandidateKontaktType | ReceiptKontaktType;
