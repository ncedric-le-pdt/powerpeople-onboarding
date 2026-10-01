import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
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

export function evaluateDocumentEligibility(documents: ExportableDocument[]): { toExport: ExportableDocumentRef[] } {
  const toExport: ExportableDocumentRef[] = [];

  for (const doc of documents) {
    if (!isActiveDocumentType(doc.documentType)) {
      continue;
    }
    if (doc.status === "verified" && doc.documentId !== null) {
      toExport.push({ documentType: doc.documentType, documentId: doc.documentId });
    }
  }

  return { toExport };
}
