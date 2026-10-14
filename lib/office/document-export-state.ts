import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { candidateKontaktTypeFor } from "@/lib/zvoove/outbound/document-routing";
import type { OfficeApplicantDocumentStatus } from "@/lib/office/applicant-detail-service";
import { evaluateDocumentEligibility, type SidePairHoldReason } from "@/lib/zvoove/outbound/document-eligibility";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";
import { STAFF_DOCUMENT_SIDE_LABEL, type DocumentSide } from "@/lib/onboarding/document-sides";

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
  /** True for a Vorseite/Rückseite whose partner side is missing or not verified: held back, see describePairHolds. */
  heldForPair?: boolean;
}): boolean {
  if (input.heldForPair) {
    return false;
  }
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

// ---------------------------------------------------------------------
// Front/back permit documents leave for Zvoove as ONE combined PDF, and
// only when both sides are verified (see zvoove/outbound/document-
// eligibility.ts, which decides this on the server — the same pure
// function is used here, so the notice can never disagree with it).
// ---------------------------------------------------------------------

export type PairHoldDocument = {
  requirementId: string;
  documentType: string;
  documentId: string | null;
  status: OfficeApplicantDocumentStatus | null;
  side?: DocumentSide | null;
};

export type PairHold = {
  /**
   * incomplete: a side is missing / not verified yet.
   * partially_exported: both sides are verified, but exactly one was already sent to
   * Zvoove on its own (before combined PDFs) — nothing is sent automatically.
   */
  kind: "incomplete" | "partially_exported";
  /** e.g. "Aufenthaltstitel" */
  documentTypeLabel: string;
  /** e.g. "Rückseite fehlt" — one entry per side that blocks the pair. */
  reasons: string[];
  /** The verified side(s) that are being held back. */
  heldDocumentIds: string[];
};

const PAIR_HOLD_REASON_TEXT: Record<SidePairHoldReason, string> = {
  missing: "fehlt",
  unverified: "ist noch nicht geprüft",
  ambiguous: "liegt mehrfach vor",
};

/**
 * Permit documents with a verified side whose other side is missing or not
 * verified yet. Nothing is sent to Zvoove for them (not even the verified
 * side alone); the reason is shown next to the export action. A permit
 * where no side is verified yet is just "in review", not a hold.
 */
export function describePairHolds(
  documents: PairHoldDocument[],
  exportStates: Record<string, DocumentExportState> | null = null,
): PairHold[] {
  const labels = new Map(DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition.label]));
  const { held, pairs } = evaluateDocumentEligibility(
    documents.map((doc) => ({
      requirementId: doc.requirementId,
      documentType: doc.documentType,
      isRequired: true,
      documentId: doc.documentId,
      status: doc.status,
      side: doc.side ?? null,
    })),
  );

  const partial: PairHold[] = [];
  if (exportStates) {
    for (const pair of pairs) {
      const front = exportStates[pair.front.documentId] === "exported";
      const back = exportStates[pair.back.documentId] === "exported";
      if (front !== back) {
        partial.push({
          kind: "partially_exported",
          documentTypeLabel: labels.get(pair.documentType) ?? pair.documentType,
          reasons: [`${STAFF_DOCUMENT_SIDE_LABEL[front ? "front" : "back"]} wurde bereits einzeln an zvoove übertragen`],
          heldDocumentIds: [pair.front.documentId, pair.back.documentId],
        });
      }
    }
  }

  const incomplete: PairHold[] = held
    .filter((hold) => hold.waitingDocumentIds.length > 0)
    .map((hold) => ({
      kind: "incomplete" as const,
      documentTypeLabel: labels.get(hold.documentType) ?? hold.documentType,
      reasons: (["front", "back"] as const).flatMap((side) => {
        const reason = hold[side];
        return reason ? [`${STAFF_DOCUMENT_SIDE_LABEL[side]} ${PAIR_HOLD_REASON_TEXT[reason]}`] : [];
      }),
      heldDocumentIds: hold.waitingDocumentIds,
    }));

  return [...partial, ...incomplete];
}
