import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import {
  formatZvooveDocumentErrorExplanation,
  formatZvooveDocumentExportStatusLabel,
  formatZvooveExportErrorExplanation,
  formatZvooveExportFieldLabel,
} from "@/lib/office/applicant-detail-labels";
import type { ZvooveExportAttemptEntry } from "@/lib/office/zvoove-export-history-service";

type ZvooveAttemptDetailsProps = {
  attempt: ZvooveExportAttemptEntry;
};

const UNKNOWN_OFFICE_USER_LABEL = "Unbekannt";

/**
 * The body of one Zvoove export attempt — shared by the per-applicant
 * Exportverlauf dialog and the global Exportverlauf's inline details row,
 * so both present the same attempt identically. The caller renders the
 * attempt's own header (timestamp/status/applicant) around it.
 *
 * Errors are shown as a German explanation with the raw stored code
 * underneath as secondary diagnostic text. attempted_fields are field
 * NAMES only: on a successful outcome they were transferred and
 * verified; on any other outcome they were only attempted, and are
 * labeled that way rather than claimed as transferred.
 */
export function ZvooveAttemptDetails({ attempt }: ZvooveAttemptDetailsProps) {
  const transferred = attempt.status === "success" || attempt.status === "partial_success";
  const fieldLabels = attempt.attemptedFields.map(formatZvooveExportFieldLabel);

  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs text-brand-muted">Personalnummer: {attempt.personalnummer}</p>
      <p className="text-xs text-brand-muted">Ausgelöst von: {attempt.actorName ?? UNKNOWN_OFFICE_USER_LABEL}</p>
      {attempt.resolvedAt ? (
        <p className="text-xs text-brand-muted">Abgeschlossen: {formatGermanDateTime(attempt.resolvedAt)}</p>
      ) : (
        attempt.status === "pending" && (
          <p className="text-xs text-brand-muted">Diese Übertragung wurde (noch) nicht abgeschlossen.</p>
        )
      )}

      {attempt.errorCode && (
        <div className="mt-1">
          <p className="text-xs text-red-600">{formatZvooveExportErrorExplanation(attempt.errorCode)}</p>
          <p className="text-[11px] text-brand-muted">Fehlercode: {attempt.errorCode}</p>
        </div>
      )}

      {fieldLabels.length > 0 && (
        <p className="mt-1 text-xs text-brand-muted">
          {transferred ? "Übertragene Felder" : "Versuchte Felder"}: {fieldLabels.join(", ")}
        </p>
      )}
      {fieldLabels.length === 0 && attempt.status === "already_current" && (
        <p className="mt-1 text-xs text-brand-muted">Keine Felder geändert – die Daten in zvoove waren bereits aktuell.</p>
      )}

      {attempt.documents.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5 border-t border-brand-border pt-2">
          {attempt.documents.map((doc) => (
            <li key={doc.documentExportId} className="text-xs text-brand-muted">
              <span className="font-medium text-brand-charcoal">{doc.documentTypeLabel}</span>
              {" · "}
              {doc.route}
              {" · "}
              {formatZvooveDocumentExportStatusLabel(doc.status)}
              {doc.errorHttpStatus !== null && ` · HTTP-Status: ${doc.errorHttpStatus}`}
              {doc.errorCode && ` · Fehlercode: ${doc.errorCode}`}
              {` · ${formatGermanDateTime(doc.resolvedAt ?? doc.createdAt)}`}
              {doc.errorCode && (
                <span className="block text-red-600">{formatZvooveDocumentErrorExplanation(doc.errorCode)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {attempt.documents.length === 0 && attempt.scope === "documents_only" && attempt.status === "success" && (
        <p className="mt-1 text-xs text-brand-muted">Keine neuen Dokumente zur Übertragung.</p>
      )}
      {attempt.documents.length === 0 && attempt.status === "partial_success" && (
        <p className="mt-1 text-xs text-brand-muted">
          In dieser Übertragung wurden keine Dokumente erneut gesendet. Offene Dokumente stammen aus einer früheren
          Übertragung dieses Bewerbers und müssen dort abgestimmt werden.
        </p>
      )}
    </div>
  );
}
