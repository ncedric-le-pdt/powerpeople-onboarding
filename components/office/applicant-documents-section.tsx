import { Fragment } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { ReviewableDocumentRow } from "@/components/office/reviewable-document-row";
import { MissingDocumentsRequestDialog } from "@/components/office/missing-documents-request-dialog";
import { DocumentReminderHistoryDialog } from "@/components/office/document-reminder-history-dialog";
import { DocumentExportControls } from "@/components/office/document-export-controls";
import { ReceiptDocumentRow } from "@/components/office/receipt-document-row";
import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";
import type { UncertainTransferTimes } from "@/lib/office/attestation-window";
import type { DocumentExportStates } from "@/lib/office/document-export-state";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import { displayValue, formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { outstandingDocumentRequirements } from "@/lib/onboarding/document-requirements";
import { STAFF_DOCUMENT_SIDE_LABEL } from "@/lib/onboarding/document-sides";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { OfficeDocumentHistoryItem } from "@/lib/office/document-review-service";

type ApplicantDocumentsSectionProps = {
  applicantId: string;
  documents: OfficeApplicantDocumentItem[];
  history: OfficeDocumentHistoryItem[];
  /** null when the per-document Zvoove export states could not be loaded. */
  exportStates?: DocumentExportStates | null;
  /** When each uncertain transfer was recorded (wait indication for "Datei fehlt in zvoove"). */
  uncertainTransfers?: UncertainTransferTimes | null;
  /** Server-rendered workflow status; null when the applicant has no workflow yet. */
  workflowStatus?: OfficeWorkflowStatus | null;
  /** Rejected documents whose rejection email still needs sending (failed/stale). */
  unsentRejectionNotificationDocumentIds?: string[];
  /** Document id -> Lohn's rejection reason, for versions Lohn rejected after Office verified them. */
  lohnRejections?: Record<string, string>;
  /** Einreichungsnachweis (system-generated); null when it could not be loaded. Shown as the first row. */
  receipt?: SubmissionReceiptView | null;
  /** Server-computed: the receipt is finalized, not yet transferred and its Zvoove export is enabled. */
  receiptTransferable?: boolean;
};

const TABLE_COLUMN_COUNT = 5;

/**
 * Öffnen/Prüfen/Ablehnen (Ticket 5.13.3) live in DocumentActions, inside
 * ReviewableDocumentRow — the client-rendered current row and its
 * rejection reason, which show a successful review's returned state
 * immediately (see that component). History stays server-rendered. No
 * other action (Ersetzen, Herunterladen-as-a-permanent-link, applicant-
 * workflow actions) exists here; download is a short-lived signed URL
 * requested through DocumentActions, never a stored/rendered link.
 *
 * The Status column shows ONE status per document: Geprüft until the
 * document has been transferred to Zvoove, then Exportiert (or
 * Übertragung fehlgeschlagen / Zvoove-Übertragung unklar) — a presentation
 * rule over the unchanged review status and the per-document export
 * evidence. For an already exported applicant with verified, not yet
 * transferred documents, DocumentExportControls offers the single "Neue
 * Dokumente an zvoove übertragen" action.
 *
 * Every document_status_enum value is spelled out as text
 * (formatDocumentStatusLabel), never communicated by color/icon alone —
 * DocumentStatusIcon is a purely decorative (aria-hidden) accent placed
 * beside that same text, not a replacement for it.
 * Rejection reason renders directly beneath its own rejected document's
 * row. History (superseded versions) renders beneath the current row
 * for the same requirement, grouped by requirementId — read-only, no
 * actions, no storage internals.
 */
export function ApplicantDocumentsSection({
  applicantId,
  documents,
  history,
  exportStates = null,
  uncertainTransfers = null,
  workflowStatus = null,
  unsentRejectionNotificationDocumentIds = [],
  lohnRejections = {},
  receipt = null,
  receiptTransferable = false,
}: ApplicantDocumentsSectionProps) {
  // An applicant without a snapshot (not submitted, or submitted before the evidence model) has no
  // receipt to show; the row appears once there is one, in any of its lifecycle states.
  const showReceipt = receipt !== null && receipt.state !== "not_available";
  const historyByRequirement = new Map<string, OfficeDocumentHistoryItem[]>();
  for (const item of history) {
    const existing = historyByRequirement.get(item.requirementId);
    if (existing) {
      existing.push(item);
    } else {
      historyByRequirement.set(item.requirementId, [item]);
    }
  }

  // P1-B: one-line "complete vs. still missing" summary, so Office can
  // tell "eingereicht, Dokumente vollständig" from "eingereicht, Dokumente
  // fehlen noch" at a glance (submission status itself is in Übersicht).
  // Same outstanding rule as the applicant's own pages and the reminder
  // job (outstandingDocumentRequirements). Rows are one per document, or
  // one per requirement without a document — regrouped by requirement.
  const requirementsById = new Map(
    documents.map((document) => [
      document.requirementId,
      { id: document.requirementId, documentType: document.documentType, isRequired: document.isRequired },
    ]),
  );
  const outstanding = outstandingDocumentRequirements(
    [...requirementsById.values()].filter(
      (requirement) => !documents.some((d) => d.requirementId === requirement.id && d.notRequired),
    ),
    documents
      .filter((document) => document.status !== null)
      .map((document) => ({ requirementId: document.requirementId, status: document.status as string })),
  );

  return (
    <DetailSection title="Dokumente">
      {documents.length > 0 &&
        (outstanding.length === 0 ? (
          <p className="mb-4 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800">
            Alle erforderlichen Dokumente wurden hochgeladen.
          </p>
        ) : (
          <p className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <span className="font-medium">Fehlende Dokumente: </span>
            {outstanding.map((requirement) => formatDocumentTypeLabel(requirement.documentType)).join(", ")}
          </p>
        ))}
      <div className="mb-4 flex flex-wrap gap-3">
        <MissingDocumentsRequestDialog applicantId={applicantId} />
        <DocumentReminderHistoryDialog applicantId={applicantId} />
      </div>
      <DocumentExportControls
        applicantId={applicantId}
        documents={documents}
        exportStates={exportStates}
        workflowStatus={workflowStatus}
        receiptTransferable={receiptTransferable}
      />
      {documents.length === 0 && !showReceipt ? (
        <p className="text-sm text-brand-muted">
          Für diese:n Bewerber:in liegen noch keine Dokumentanforderungen vor.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="border-b border-brand-border text-xs uppercase tracking-wide text-brand-muted">
              <tr>
                <th scope="col" className="py-2 pr-4">
                  Dokumenttyp
                </th>
                <th scope="col" className="py-2 pr-4">
                  Erforderlich
                </th>
                <th scope="col" className="py-2 pr-4">
                  Status
                </th>
                <th scope="col" className="py-2 pr-4">
                  Hochgeladen am
                </th>
                <th scope="col" className="py-2 pr-4">
                  <span className="sr-only">Aktion</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-brand-border">
              {showReceipt && receipt && (
                <ReceiptDocumentRow
                  applicantId={applicantId}
                  receipt={receipt}
                  columnCount={TABLE_COLUMN_COUNT}
                  reconciliationAvailable={exportStates?.resourceType != null && workflowStatus === "exported"}
                  uncertainSince={uncertainTransfers?.receipt ?? null}
                  serverNow={uncertainTransfers?.serverNow ?? null}
                />
              )}
              {documents.map((document) => {
                // A Vorseite row shows the history of the Vorseite only (and the
                // Rückseite row that of the Rückseite); an older file without a
                // side, or a row without one, still shows everything of the requirement.
                const requirementHistory = (historyByRequirement.get(document.requirementId) ?? []).filter(
                  (entry) => !document.side || !entry.side || entry.side === document.side,
                );
                const rowKey = `${document.requirementId}-${document.documentId ?? "none"}`;
                return (
                  <Fragment key={rowKey}>
                    <ReviewableDocumentRow
                      applicantId={applicantId}
                      document={document}
                      columnCount={TABLE_COLUMN_COUNT}
                      lohnRejectionReason={document.documentId ? (lohnRejections[document.documentId] ?? null) : null}
                      notificationUnsent={
                        document.documentId !== null && unsentRejectionNotificationDocumentIds.includes(document.documentId)
                      }
                      exportState={
                        exportStates && document.documentId ? (exportStates.states[document.documentId] ?? "not_exported") : null
                      }
                      reconciliationAvailable={exportStates?.resourceType != null && workflowStatus === "exported"}
                      uncertainSince={document.documentId ? (uncertainTransfers?.documents[document.documentId] ?? null) : null}
                      serverNow={uncertainTransfers?.serverNow ?? null}
                    />
                    {requirementHistory.length > 0 && (
                      <tr>
                        <td colSpan={TABLE_COLUMN_COUNT} className="pb-3 pl-0 pr-4">
                          <div className="rounded-lg bg-brand-bg-secondary p-3">
                            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-brand-muted">
                              Verlauf
                            </p>
                            <ul className="flex flex-col gap-2">
                              {requirementHistory.map((entry) => (
                                <li key={entry.documentId} className="text-sm">
                                  {entry.side && (
                                    <span className="font-medium text-brand-charcoal">{STAFF_DOCUMENT_SIDE_LABEL[entry.side]} · </span>
                                  )}
                                  <span className="text-brand-charcoal">
                                    {displayValue(entry.originalFilename)}
                                  </span>{" "}
                                  <span className="text-brand-muted">
                                    · Hochgeladen: {formatGermanDateTime(entry.uploadedAt)}
                                  </span>
                                  {entry.rejectedAt && (
                                    <>
                                      {" "}
                                      <span className="text-brand-muted">
                                        · Abgelehnt: {formatGermanDateTime(entry.rejectedAt)}
                                      </span>
                                      {entry.rejectionReason && (
                                        <span className="text-brand-muted">
                                          {" "}
                                          ({displayValue(entry.rejectionReason)})
                                        </span>
                                      )}
                                    </>
                                  )}
                                  {lohnRejections[entry.documentId] !== undefined && (
                                    <span className="text-red-700">
                                      {" "}
                                      · Von Lohn abgelehnt ({displayValue(lohnRejections[entry.documentId])})
                                    </span>
                                  )}
                                  {entry.verifiedAt && !entry.rejectedAt && (
                                    <span className="text-brand-muted">
                                      {" "}
                                      · Geprüft: {formatGermanDateTime(entry.verifiedAt)}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </DetailSection>
  );
}
