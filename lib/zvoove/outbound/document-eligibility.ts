import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { isSidedDocumentType } from "@/lib/onboarding/document-sides";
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

// Permit documents (Aufenthaltstitel, Arbeitserlaubnis): up to two files per
// requirement, no side labels required.
//
// Each file is judged on its own review status. Of the files that are
// verified (and not rejected by Lohn):
//
//   none      nothing is exported
//   one       that file is exported alone — a second file that is missing,
//             unreviewed or rejected never blocks it
//   two       they leave as ONE combined PDF, in a deterministic order
//             (see orderPermitFiles)
//
// A side label (front/back) is historical metadata only: it influences the
// order of a combined PDF (Vorseite first) and nothing else.
export type ExportablePair = {
  documentType: string;
  requirementId: string;
  /** First and second file of the combined PDF, in export order. */
  files: [ExportableDocumentRef, ExportableDocumentRef];
};

export type DocumentEligibility = {
  /** Documents exported on their own (every other type, and a permit with exactly one verified file). */
  toExport: ExportableDocumentRef[];
  /** Permits with two verified files: one combined PDF each. */
  pairs: ExportablePair[];
};

type PermitDocument = ExportableDocument;

const SIDE_RANK: Record<string, number> = { front: 0, back: 1 };

/**
 * Deterministic order of the files of one combined PDF: labelled Vorseite
 * before Rückseite, unlabelled files after labelled ones; then upload time
 * (oldest first); then the document id. The same set of files always gives
 * the same order, so a retry rebuilds the same PDF and the same evidence key.
 */
export function orderPermitFiles<T extends { documentId: string | null; side?: string | null; uploadedAt?: string | null }>(files: T[]): T[] {
  return [...files].sort((a, b) => {
    const rank = (SIDE_RANK[a.side ?? ""] ?? 2) - (SIDE_RANK[b.side ?? ""] ?? 2);
    if (rank !== 0) return rank;
    const uploaded = (a.uploadedAt ?? "").localeCompare(b.uploadedAt ?? "");
    if (uploaded !== 0) return uploaded;
    return (a.documentId ?? "").localeCompare(b.documentId ?? "");
  });
}

export function evaluateDocumentEligibility(documents: PermitDocument[]): DocumentEligibility {
  // Kept in the order the documents arrived, so a permit file that goes out
  // alone keeps its place among the other documents.
  const exportEntries: { index: number; ref: ExportableDocumentRef }[] = [];
  const permitGroups = new Map<string, { documentType: string; requirementId: string; verified: { index: number; doc: PermitDocument }[] }>();

  for (const [index, doc] of documents.entries()) {
    if (!isActiveDocumentType(doc.documentType)) {
      continue;
    }
    if (doc.status !== "verified" || doc.documentId === null) {
      continue;
    }

    if (isSidedDocumentType(doc.documentType)) {
      const key = `${doc.documentType}:${doc.requirementId}`;
      let group = permitGroups.get(key);
      if (!group) {
        group = { documentType: doc.documentType, requirementId: doc.requirementId, verified: [] };
        permitGroups.set(key, group);
      }
      group.verified.push({ index, doc });
      continue;
    }

    exportEntries.push({ index, ref: { documentType: doc.documentType, documentId: doc.documentId } });
  }

  const pairs: ExportablePair[] = [];
  for (const group of permitGroups.values()) {
    const ordered = orderPermitFiles(group.verified.map((entry) => entry.doc));
    if (ordered.length === 2) {
      pairs.push({
        documentType: group.documentType,
        requirementId: group.requirementId,
        files: [
          { documentType: group.documentType, documentId: ordered[0].documentId! },
          { documentType: group.documentType, documentId: ordered[1].documentId! },
        ],
      });
      continue;
    }
    // One file (the normal case), or - defensively, the database allows two
    // per requirement - more than two: each goes out on its own.
    for (const entry of group.verified) {
      exportEntries.push({ index: entry.index, ref: { documentType: group.documentType, documentId: entry.doc.documentId! } });
    }
  }

  const toExport = exportEntries.sort((a, b) => a.index - b.index).map((entry) => entry.ref);
  return { toExport, pairs };
}
