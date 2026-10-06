import type { LohnReviewDocument } from "@/lib/lohn/review-service";

/**
 * True exactly when the document is an 'unchecked' member of the
 * authoritative review set (internal_lohn_review_document_set): current,
 * Office-verified, successfully exported, no Lohn decision and not
 * acknowledged by an earlier completion. Every input is the database's own
 * fact from lohn_get_review_documents (which already excludes retired
 * types), so a grandfathered version (acknowledged, no decision) is never
 * mislabelled. Completion availability itself comes from the progress RPC.
 */
export function isUncheckedReviewDocument(
  doc: Pick<LohnReviewDocument, "isCurrent" | "status" | "exportedAt" | "lohnDecision" | "isAcknowledged">,
): boolean {
  return (
    doc.isCurrent &&
    doc.status === "verified" &&
    doc.exportedAt !== null &&
    doc.lohnDecision === null &&
    !doc.isAcknowledged
  );
}
