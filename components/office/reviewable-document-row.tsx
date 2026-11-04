"use client";

import { useState } from "react";
import { DocumentActions } from "@/components/office/document-actions";
import {
  DocumentReconciliationAction,
  RECONCILIATION_NOTICE_STYLES,
  type ReconciliationNotice,
} from "@/components/office/document-reconciliation-action";
import { DocumentNotRequiredButton } from "@/components/office/document-not-required-button";
import { DocumentStatusIcon } from "@/components/ui/document-status-icon";
import { useApplicantExportState } from "@/components/office/applicant-export-state";
import { describeExportStatusOverride, RECONCILIATION_LABEL, type DocumentExportState } from "@/lib/office/document-export-state";
import {
  displayValue,
  formatDocumentStatusLabel,
  formatDocumentTypeLabel,
} from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { OfficeReviewedDocumentState } from "@/lib/office/document-review-service";

type ReviewableDocumentRowProps = {
  applicantId: string;
  document: OfficeApplicantDocumentItem;
  columnCount: number;
  /** Server-rendered Zvoove export state of this document; null when it could not be loaded. */
  exportState?: DocumentExportState | null;
  /** The backend can run the Zvoove reconciliation check for this applicant (exported, target type known). */
  reconciliationAvailable?: boolean;
  /** When the uncertain transfer was recorded, and the server time it was read at (wait indication only). */
  uncertainSince?: string | null;
  serverNow?: string | null;
  /** This rejected document's rejection email failed or went stale and can be retried. */
  notificationUnsent?: boolean;
  /**
   * Lohn rejected this (Office-verified, exported) version; its Office
   * status stays "Geprüft"/"Exportiert" for the history and this marker
   * shows the additional fact. Null/undefined when Lohn did not reject it.
   */
  lohnRejectionReason?: string | null;
};

const OVERRIDE_TONE_STYLES = {
  success: "text-emerald-700",
  error: "text-red-600",
  warning: "text-orange-700",
} as const;

type ReviewedOverride = {
  /** The server-rendered status this override was recorded against. */
  baseStatus: OfficeApplicantDocumentItem["status"];
  state: OfficeReviewedDocumentState;
};

/**
 * One current document row plus its rejection-reason row.
 *
 * After a successful verify/reject, the row shows the state the Server
 * Action returned (the state the database just committed) immediately.
 * It does not wait for router.refresh(): in production builds a refresh
 * after a Server Action was observed to fetch the correct updated page
 * and then intermittently never apply it, leaving "Hochgeladen" and the
 * review buttons on screen.
 *
 * The returned state is only used while the server-rendered status is
 * still the one it was recorded against. As soon as newer server data
 * arrives (the refresh does apply, or a later navigation), the server
 * value wins again. A failed action never reaches onReviewed, so the row
 * is never changed optimistically.
 */
export function ReviewableDocumentRow({
  applicantId,
  document,
  columnCount,
  exportState = null,
  reconciliationAvailable = false,
  uncertainSince = null,
  serverNow = null,
  notificationUnsent = false,
  lohnRejectionReason = null,
}: ReviewableDocumentRowProps) {
  const [override, setOverride] = useState<ReviewedOverride | null>(null);
  const [reconciliationNotice, setReconciliationNotice] = useState<ReconciliationNotice | null>(null);
  const { reportReviewed, exportStates } = useApplicantExportState();

  const reviewed = override !== null && override.baseStatus === document.status ? override.state : null;
  const status = reviewed?.status ?? document.status;
  const rejectionReason = reviewed ? reviewed.rejectionReason : document.rejectionReason;
  // A state learned from a just-finished export wins over the server-rendered one.
  const exportOverride = describeExportStatusOverride({
    reviewStatus: status,
    exportState: (document.documentId ? exportStates[document.documentId] : undefined) ?? exportState,
  });

  return (
    <>
      <tr>
        <td className="py-2 pr-4 font-medium text-brand-charcoal">{formatDocumentTypeLabel(document.documentType, document.side)}</td>
        <td className="py-2 pr-4 text-brand-muted">{document.isRequired ? "Ja" : "Nein"}</td>
        <td className="py-2 pr-4 text-brand-muted">
          <span className="flex items-center gap-1.5">
            <DocumentStatusIcon status={status} />
            {exportOverride ? (
              <span className={OVERRIDE_TONE_STYLES[exportOverride.tone]}>{exportOverride.label}</span>
            ) : (
              formatDocumentStatusLabel(status)
            )}
          </span>
          {document.notRequired && <span className="mt-1 block text-xs font-medium text-brand-charcoal">Nicht erforderlich</span>}
        </td>
        <td className="py-2 pr-4 text-brand-muted">
          {/* A pending_upload row's timestamp is when the upload was prepared, not an upload time. */}
          {status === "pending_upload"
            ? `Nicht abgeschlossen (gestartet ${formatGermanDateTime(document.uploadedAt)})`
            : formatGermanDateTime(document.uploadedAt)}
        </td>
        <td className="py-2 pr-4">
          {!document.notRequired && (
            <div className="mb-1">
              <DocumentNotRequiredButton applicantId={applicantId} requirementId={document.requirementId} />
            </div>
          )}
          <DocumentActions
            applicantId={applicantId}
            documentId={document.documentId}
            status={status}
            notificationUnsent={notificationUnsent}
            onReviewed={(state) => {
              setOverride({ baseStatus: document.status, state });
              if (document.documentId) {
                reportReviewed(document.documentId, state.status);
              }
            }}
          />
        </td>
      </tr>
      {exportOverride?.label === RECONCILIATION_LABEL && document.documentId && (
        <tr>
          <td colSpan={columnCount} className="pb-2 pl-0 pr-4 text-sm">
            <p className="text-brand-muted">
              Die Übertragung dieses Dokuments an zvoove ist unklar: zvoove hat nicht eindeutig geantwortet, die Datei kann dort
              trotzdem angekommen sein. Das Dokument ist bereits geprüft und wird nicht automatisch erneut gesendet, damit keine
              doppelten Dateien entstehen.
            </p>
            {reconciliationAvailable && (
              <div className="mt-2">
                <DocumentReconciliationAction
                  applicantId={applicantId}
                  documentId={document.documentId}
                  uncertainSince={uncertainSince}
                  serverNow={serverNow}
                  onNotice={setReconciliationNotice}
                />
              </div>
            )}
          </td>
        </tr>
      )}
      {reconciliationNotice && (
        <tr>
          <td colSpan={columnCount} className="pb-2 pl-0 pr-4">
            <p
              role={reconciliationNotice.tone === "error" ? "alert" : "status"}
              className={`text-sm ${RECONCILIATION_NOTICE_STYLES[reconciliationNotice.tone]}`}
            >
              {reconciliationNotice.message}
            </p>
          </td>
        </tr>
      )}
      {lohnRejectionReason !== null && (
        <tr>
          <td colSpan={columnCount} className="pb-2 pl-0 pr-4 text-sm">
            <span className="font-medium text-red-700">Von Lohn abgelehnt: </span>
            <span className="text-brand-charcoal">{displayValue(lohnRejectionReason)}</span>
          </td>
        </tr>
      )}
      {status === "rejected" && rejectionReason && (
        <tr>
          <td colSpan={columnCount} className="pb-2 pl-0 pr-4 text-sm">
            <span className="text-brand-muted">Ablehnungsgrund: </span>
            <span className="text-brand-charcoal">{displayValue(rejectionReason)}</span>
          </td>
        </tr>
      )}
    </>
  );
}
