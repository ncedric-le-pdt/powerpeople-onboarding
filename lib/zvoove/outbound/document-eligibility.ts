import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { isSidedDocumentType, toDocumentSide } from "@/lib/onboarding/document-sides";
import type { ExportableDocument } from "./document-export-rpc";

// Document export eligibility (pure, no I/O, no Zvoove/DB awareness).
// Every current document is judged independently; none of them can block
// the applicant/profile export or another document.
//
//   verified, active type            -> candidate for export
//   missing / pending_upload         -> skipped
//   uploaded, not yet reviewed       -> skipped
//   rejected                         -> skipped
//   retired document type            -> skipped, whatever its status
//
// "current" already means non-superseded — office_get_applicant_documents
// (the source of ExportableDocument rows) never returns a superseded row
// (it left-joins on `status <> 'superseded'`), so this function never
// needs to reason about supersession itself.
//
// Whether a candidate has a Zvoove route, and whether this exact version
// was already exported to the current target, are decided later by the
// document phase (routing table + the settled-export lookup) — they are
// I/O- and target-dependent, so they are not this function's concern.
//
// Retired document types (Ticket 5.11.8's obsolete types and, since
// Ticket P1, identity_document) are dropped first: never exported, on the
// candidate and the employee side alike, before any storage read,
// checksumming or settled-export lookup.

export type ExportableDocumentRef = { documentType: string; documentId: string };

// Front/back documents (Aufenthaltstitel, Arbeitserlaubnis).
//
// A file that carries an explicit side is never exported alone: Vorseite
// and Rückseite leave as ONE combined PDF, and only once both sides are
// verified. Until then the available side is held back and the reason is
// reported (never silently dropped, never exported by itself). A permit
// file WITHOUT a side (uploaded before sides existed) is not part of a
// pair and keeps exporting on its own, exactly as before.
export type SidePairHoldReason =
  | "missing" // no file for that side
  | "unverified" // a file exists but is not verified (uploaded, rejected or rejected by Lohn)
  | "ambiguous"; // more than one verified file for that side

export type ExportablePair = {
  documentType: string;
  requirementId: string;
  front: ExportableDocumentRef;
  back: ExportableDocumentRef;
};

export type HeldPair = {
  documentType: string;
  requirementId: string;
  /** Per side: why that side blocks the pair, or null when that side is fine. */
  front: SidePairHoldReason | null;
  back: SidePairHoldReason | null;
  /** The verified file of a side that is ready and waiting for the other. */
  waitingDocumentIds: string[];
};

export type DocumentEligibility = {
  /** Documents exported on their own (everything except side-labelled permit files). */
  toExport: ExportableDocumentRef[];
  /** Complete, fully verified front + back pairs: one combined PDF each. */
  pairs: ExportablePair[];
  /** Side-labelled permit documents that are NOT exported yet, with the reason. */
  held: HeldPair[];
};

type SideDocument = ExportableDocument;

export function evaluateDocumentEligibility(documents: SideDocument[]): DocumentEligibility {
  const toExport: ExportableDocumentRef[] = [];
  const sideGroups = new Map<string, { documentType: string; requirementId: string; front: SideDocument[]; back: SideDocument[] }>();

  for (const doc of documents) {
    if (!isActiveDocumentType(doc.documentType)) {
      continue;
    }

    const side = isSidedDocumentType(doc.documentType) ? toDocumentSide(doc.side) : null;
    if (side !== null && doc.documentId !== null) {
      const key = `${doc.documentType}:${doc.requirementId}`;
      let group = sideGroups.get(key);
      if (!group) {
        group = { documentType: doc.documentType, requirementId: doc.requirementId, front: [], back: [] };
        sideGroups.set(key, group);
      }
      group[side].push(doc);
      continue;
    }

    if (doc.status === "verified" && doc.documentId !== null) {
      toExport.push({ documentType: doc.documentType, documentId: doc.documentId });
    }
  }

  const pairs: ExportablePair[] = [];
  const held: HeldPair[] = [];

  for (const group of sideGroups.values()) {
    const frontVerified = group.front.filter((doc) => doc.status === "verified");
    const backVerified = group.back.filter((doc) => doc.status === "verified");

    if (frontVerified.length === 1 && backVerified.length === 1) {
      pairs.push({
        documentType: group.documentType,
        requirementId: group.requirementId,
        front: { documentType: group.documentType, documentId: frontVerified[0].documentId! },
        back: { documentType: group.documentType, documentId: backVerified[0].documentId! },
      });
      continue;
    }

    const reasonFor = (all: SideDocument[], verified: SideDocument[]): SidePairHoldReason | null =>
      verified.length === 1 ? null : verified.length > 1 ? "ambiguous" : all.length === 0 ? "missing" : "unverified";

    held.push({
      documentType: group.documentType,
      requirementId: group.requirementId,
      front: reasonFor(group.front, frontVerified),
      back: reasonFor(group.back, backVerified),
      waitingDocumentIds: [...frontVerified, ...backVerified].map((doc) => doc.documentId!),
    });
  }

  return { toExport, pairs, held };
}
