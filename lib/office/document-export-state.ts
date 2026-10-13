import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { candidateKontaktTypeFor } from "@/lib/zvoove/outbound/document-routing";
import type { OfficeApplicantDocumentStatus } from "@/lib/office/applicant-detail-service";

// Pure, client-safe helpers for the per-document Zvoove export state shown
// next to (never instead of) the Office review status.

/** not_exported: no export evidence for the current Zvoove target. */
export type DocumentExportState = "not_exported" | "exported" | "failed" | "reconciliation_required";

export type DocumentExportStates = {
  /** Resource type of the applicant's current Zvoove target, null when it could not be determined. */
  resourceType: "candidate" | "employee" | null;
  states: Record<string, DocumentExportState>;
};

/**
 * Whether the "Neue Dokumente an zvoove übertragen" action would send
 * this document: only a verified document of an active type that has a
 * Zvoove route, and only while it has no settled export — a clean
 * failure is retryable, a reconciliation_required one is blocked pending
 * manual resolution, an exported one is never sent again. Mirrors the
 * server-side document phase; the server remains the authority.
 */
export function isDocumentTransferable(input: {
  documentType: string;
  reviewStatus: OfficeApplicantDocumentStatus | null;
  exportState: DocumentExportState;
  resourceType: "candidate" | "employee" | null;
}): boolean {
  if (input.reviewStatus !== "verified" || !isActiveDocumentType(input.documentType)) {
    return false;
  }
  if (input.exportState !== "not_exported" && input.exportState !== "failed") {
    return false;
  }
  if (input.resourceType === null) {
    return false;
  }
  return input.resourceType === "employee" || candidateKontaktTypeFor(input.documentType) !== null;
}

export const RECONCILIATION_LABEL = "Zvoove-Übertragung unklar – Abgleich erforderlich";

export type DocumentStatusOverride = { label: string; tone: "success" | "error" | "warning" };

/**
 * The single visible status of a document row is a presentation rule over
 * two facts that stay separate in the database: the Office review status
 * (never changed by an export) and the per-document export evidence.
 *
 *   uploaded / rejected / missing ...... the review label, unchanged
 *   verified, no export evidence ....... "Geprüft" (the review label)
 *   verified + exported ................ "Exportiert"
 *   verified + latest clean failure .... "Übertragung fehlgeschlagen" (retryable)
 *   verified + reconciliation_required . "Zvoove-Übertragung unklar – Abgleich erforderlich"
 *
 * Returns null when the review label should be shown as is. Only a
 * verified document can be overridden — export evidence can only exist for
 * one, and a rejected document must keep reading "Abgelehnt".
 */
export function describeExportStatusOverride(input: {
  reviewStatus: OfficeApplicantDocumentStatus | null;
  exportState: DocumentExportState | null;
}): DocumentStatusOverride | null {
  if (input.reviewStatus !== "verified") return null;
  if (input.exportState === "exported") return { label: "Exportiert", tone: "success" };
  if (input.exportState === "failed") return { label: "Übertragung fehlgeschlagen", tone: "error" };
  if (input.exportState === "reconciliation_required") return { label: RECONCILIATION_LABEL, tone: "warning" };
  return null;
}
