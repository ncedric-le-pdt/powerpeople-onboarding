import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import type { ExportableDocument } from "./document-export-rpc";

// Ticket T11 — final, architecture-locked eligibility rules (pure, no I/O,
// no Zvoove/DB awareness):
//
//               | current + verified | missing | uploaded/unverified | rejected
// required      | export             | BLOCK   | BLOCK                | BLOCK
// optional      | export             | ignore  | ignore               | ignore
//
// "current" already means non-superseded — office_get_applicant_documents
// (the source of ExportableDocument rows) never returns a superseded row
// in the first place (it left-joins on `status <> 'superseded'`), so this
// function never needs to reason about supersession itself.
//
// pending_upload counts as "uploaded/unverified" for gate purposes (not
// verified, not absent) — it blocks a required requirement exactly like a
// fully-uploaded, not-yet-reviewed document does.
//
// Retired document types (Ticket 5.11.8's obsolete types and, since
// Ticket P1, identity_document) are dropped first, whatever their
// historical is_required value or status: never a block, never exported.
// Because this runs before routing, storage reads, checksumming, and the
// settled-export (reconciliation) lookup, a retired document is never
// touched by the export at all — on the candidate and the employee side
// alike. Mirrors applicant_required_documents_verified's own exclusion.

export type DocumentEligibilityResult =
  | { eligible: true; toExport: { documentType: string; documentId: string }[] }
  | { eligible: false; blockedDocumentTypes: string[] };

export function evaluateDocumentEligibility(documents: ExportableDocument[]): DocumentEligibilityResult {
  const blockedDocumentTypes: string[] = [];
  const toExport: { documentType: string; documentId: string }[] = [];

  for (const doc of documents) {
    if (!isActiveDocumentType(doc.documentType)) {
      continue;
    }

    const isCurrentlyVerified = doc.status === "verified" && doc.documentId !== null;

    if (doc.isRequired) {
      if (!isCurrentlyVerified) {
        blockedDocumentTypes.push(doc.documentType);
        continue;
      }
      toExport.push({ documentType: doc.documentType, documentId: doc.documentId as string });
      continue;
    }

    // Optional: only a currently-verified document is ever exported.
    // Absent, uploaded/unverified, and rejected are all silently skipped
    // — never a block, regardless of requirement state.
    if (isCurrentlyVerified) {
      toExport.push({ documentType: doc.documentType, documentId: doc.documentId as string });
    }
  }

  if (blockedDocumentTypes.length > 0) {
    return { eligible: false, blockedDocumentTypes };
  }
  return { eligible: true, toExport };
}
