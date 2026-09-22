// Ticket T11 — final, business-confirmed PP document_type -> Zvoove
// Kontakt-type routing table. Business-confirmed mappings only; never
// invented. SB ("Serienbrief") is deliberately excluded — confirmed
// unrelated to any PP document type.
//
// AE/IS/GB are evidence-backed (live Kontakt subjects observed against a
// real historical candidate). PA (identity_document) is business-
// confirmed but its live-upload behavior remains unvalidated pending a
// dedicated, separately-approved test against a non-Jasin applicant with
// a genuinely verified identity document — see this ticket's own
// architecture report. Shipping PA identically to AE/IS/GB in code is a
// deliberate choice (no special-cased bypass), per explicit instruction.
export const CANDIDATE_DOCUMENT_ROUTE = {
  identity_document: "PA",
  residence_permit: "AE",
  work_permit: "AE",
  university_enrollment_certificate: "IS",
  school_certificate: "IS",
  infection_protection_instruction: "GB",
} as const;

export type CandidateKontaktType = (typeof CANDIDATE_DOCUMENT_ROUTE)[keyof typeof CANDIDATE_DOCUMENT_ROUTE];

/**
 * Ticket T11.4 — TEMPORARY operational override, active only while
 * candidate PA Kontakt-create returns Zvoove HTTP 400 (Ticket T11.2's
 * production investigation: error_code unexpected_status, error_http_status
 * 400, confirmed zero remote side effect — see Jasin's own
 * reconciliation_required audit row). identity_document must still reach
 * Zvoove even though PA itself is unusable right now, so it is routed to
 * the existing, already-working AE Kontakt instead. This does NOT change
 * the canonical/intended mapping in CANDIDATE_DOCUMENT_ROUTE above
 * (identity_document -> PA remains documented there, unchanged) — this
 * override is consulted first by candidateKontaktTypeFor below and wins
 * only for the entries listed here. Deleting this override (or the one
 * entry) restores PA automatically, with no other code change required.
 */
const TEMPORARY_CANDIDATE_ROUTE_OVERRIDE: Partial<Record<keyof typeof CANDIDATE_DOCUMENT_ROUTE, CandidateKontaktType>> = {
  identity_document: "AE",
};

/**
 * Resolves a PP document_type to its Zvoove Kontakt type code, or null
 * for any document type with no confirmed route (e.g. an obsolete
 * document type, or any future PP document type not yet mapped) — the
 * orchestrator must treat null as "nothing to export for this document",
 * never as an error, and never as a block on an otherwise-eligible
 * document. Checks TEMPORARY_CANDIDATE_ROUTE_OVERRIDE first so an active
 * override always wins over the canonical table.
 */
export function candidateKontaktTypeFor(documentType: string): CandidateKontaktType | null {
  const override = (TEMPORARY_CANDIDATE_ROUTE_OVERRIDE as Record<string, CandidateKontaktType | undefined>)[documentType];
  if (override !== undefined) {
    return override;
  }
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
