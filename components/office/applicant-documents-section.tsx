import { Fragment } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { DocumentActions } from "@/components/office/document-actions";
import { MissingDocumentsRequestDialog } from "@/components/office/missing-documents-request-dialog";
import { DocumentReminderHistoryDialog } from "@/components/office/document-reminder-history-dialog";
import { DocumentStatusIcon } from "@/components/ui/document-status-icon";
import {
  displayValue,
  formatDocumentStatusLabel,
  formatDocumentTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { outstandingDocumentRequirements } from "@/lib/onboarding/document-requirements";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { OfficeDocumentHistoryItem } from "@/lib/office/document-review-service";

type ApplicantDocumentsSectionProps = {
  applicantId: string;
  documents: OfficeApplicantDocumentItem[];
  history: OfficeDocumentHistoryItem[];
};

const TABLE_COLUMN_COUNT = 5;

/**
 * Öffnen/Prüfen/Ablehnen (Ticket 5.13.3) live entirely in DocumentActions,
 * the only client-rendered piece of an otherwise server-rendered table —
 * same "small client island" pattern as ApplicantTable/SortButton. No
 * other action (Ersetzen, Herunterladen-as-a-permanent-link, applicant-
 * workflow actions) exists here; download is a short-lived signed URL
 * requested through DocumentActions, never a stored/rendered link.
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
export function ApplicantDocumentsSection({ applicantId, documents, history }: ApplicantDocumentsSectionProps) {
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
    [...requirementsById.values()],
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
      {documents.length === 0 ? (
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
              {documents.map((document) => {
                const requirementHistory = historyByRequirement.get(document.requirementId) ?? [];
                const rowKey = `${document.requirementId}-${document.documentId ?? "none"}`;
                return (
                  <Fragment key={rowKey}>
                    <tr>
                      <td className="py-2 pr-4 font-medium text-brand-charcoal">
                        {formatDocumentTypeLabel(document.documentType)}
                      </td>
                      <td className="py-2 pr-4 text-brand-muted">{document.isRequired ? "Ja" : "Nein"}</td>
                      <td className="py-2 pr-4 text-brand-muted">
                        <span className="flex items-center gap-1.5">
                          <DocumentStatusIcon status={document.status} />
                          {formatDocumentStatusLabel(document.status)}
                        </span>
                      </td>
                      <td className="py-2 pr-4 text-brand-muted">{formatGermanDateTime(document.uploadedAt)}</td>
                      <td className="py-2 pr-4">
                        <DocumentActions
                          applicantId={applicantId}
                          documentId={document.documentId}
                          status={document.status}
                        />
                      </td>
                    </tr>
                    {document.status === "rejected" && document.rejectionReason && (
                      <tr>
                        <td colSpan={TABLE_COLUMN_COUNT} className="pb-2 pl-0 pr-4 text-sm">
                          <span className="text-brand-muted">Ablehnungsgrund: </span>
                          <span className="text-brand-charcoal">{displayValue(document.rejectionReason)}</span>
                        </td>
                      </tr>
                    )}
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
