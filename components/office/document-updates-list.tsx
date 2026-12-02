import { clsx } from "clsx";
import Link from "next/link";
import { Card } from "@/components/ui/card";
import { DocumentCompleteButton } from "@/components/office/document-complete-button";
import { DocumentNotRequiredButton } from "@/components/office/document-not-required-button";
import { HighlightedName } from "@/components/office/find-in-table";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime, OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import type { OfficeDocumentUpdateItem, OfficeDocumentUpdateReason, OfficeDocumentUpdateState } from "@/lib/office/dashboard-service";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";
import { informationRequestAnchorId } from "@/lib/office/information-request-labels";

type DocumentUpdatesListProps = {
  items: OfficeDocumentUpdateItem[];
  /** Current page of /office/updates, so the detail page can return to it. */
  page?: number;
  /** Active search term: only changes the empty state. */
  search?: string | null;
  /** Administrators only: offers "Erledigt" and "Nicht erforderlich". The server enforces this itself. */
  canResolveDocuments?: boolean;
};

// "missing" (never uploaded) and "waiting" (requested or rejected, replacement not received) stay two
// workflow states in the data, but Office sees one status: Fehlt. The reason text next to it still says why.
const STATE_LABELS: Record<OfficeDocumentUpdateState, string> = {
  missing: "Fehlt",
  waiting: "Fehlt",
  submitted: "Nachgereicht",
};

// Why the document is on the queue; shown next to the state so Office sees what to do.
const REASON_LABELS: Record<OfficeDocumentUpdateReason, string> = {
  missing: "Noch nicht hochgeladen",
  requested: "Nachreichung angefordert, noch nicht eingegangen",
  rejected_by_office: "Von Office abgelehnt, Ersatz fehlt",
  rejected_by_lohn: "Von Lohn abgelehnt, Ersatz fehlt",
  review: "Neu hochgeladen, Prüfung offen",
};

const STATE_STYLES: Record<OfficeDocumentUpdateState, string> = {
  missing: "bg-red-100 text-red-800",
  waiting: "bg-red-100 text-red-800",
  submitted: "bg-purple-100 text-purple-800",
};

function documentLabel(documentType: string): string {
  return DOCUMENT_REQUIREMENT_DEFINITIONS.find((d) => d.documentType === documentType)?.label ?? documentType;
}

/**
 * The Aktualisierung work queue (page /office/updates) — one row per
 * applicant with an actionable document issue, regardless of their workflow
 * status (an exported applicant appears too). Per document: "Fehlt" (a
 * required document never uploaded, or requested / rejected by Office or Lohn
 * with the replacement not received; the reason says which) or "Nachgereicht"
 * (new upload, Office must review); a failed notification email is flagged so
 * Office can retry it on the detail page. An applicant's answer to an Office
 * information request ("Antwort auf Informationsanfrage") is listed in the same
 * row until Office resolves the request; it links straight to that request on
 * the detail page. Ordering comes from the database (review first, then failed
 * email, then newest).
 */
export function DocumentUpdatesList({ items, page = 1, search = null, canResolveDocuments = false }: DocumentUpdatesListProps) {
  if (items.length === 0) {
    return (
      <Card className="flex min-h-[160px] flex-col items-center justify-center gap-2 text-center">
        <h2 className="text-base font-semibold text-brand-charcoal">{search ? "Keine Ergebnisse" : "Keine offene Nachreichung"}</h2>
        <p className="max-w-sm text-sm text-brand-muted">
          {search
            ? "Keine offene Nachreichung passt zu dieser Suche."
            : "Aktuell fehlen keine Dokumente und es gibt keine offenen Nachreichungen."}
        </p>
      </Card>
    );
  }

  return (
    <Card className="flex flex-col p-0">
      <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,2fr)_11rem] gap-4 border-b border-brand-border px-5 py-3 text-xs font-medium uppercase tracking-wide text-brand-muted sm:grid">
        <span>Bewerber:in</span>
        <span>Dokumente</span>
        <span>Letzte Aktivität</span>
      </div>
      <ul className="flex flex-col divide-y divide-brand-border">
        {items.map((item) => (
          <li
            key={item.applicantId}
            data-record-id={item.applicantId}
            className="relative grid gap-2 px-4 py-3 transition hover:bg-brand-bg-secondary/60 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_11rem] sm:gap-4 sm:px-5"
          >
            <Link
              href={buildApplicantDetailHref(item.applicantId, { source: "updates", page })}
              className="font-medium text-brand-charcoal outline-none after:absolute after:inset-0 hover:underline focus-visible:underline"
            >
              <HighlightedName text={formatApplicantName(item.firstName, item.lastName)} />
              {item.lifecycleStage ? (
                <span
                  data-testid="lifecycle-badge"
                  className="ml-2 inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700"
                >
                  {item.lifecycleStage === "archive" ? "Archiv" : item.lifecycleStage === "retention" ? "Aufbewahrung" : "Löschprüfung"}
                </span>
              ) : null}
              {item.exported ? (
                <span className="ml-2 inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800">
                  Exportiert
                </span>
              ) : null}
            </Link>
            <span className="flex flex-col gap-1">
              {item.manualWorkflowStatus && !item.documents.some((doc) => doc.state !== "missing") ? (
                <span>
                  <span
                    className={clsx(
                      "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
                      item.manualWorkflowStatus === "supplied" ? STATE_STYLES.submitted : "bg-orange-100 text-orange-800",
                    )}
                  >
                    {OFFICE_WORKFLOW_STATUS_LABELS[item.manualWorkflowStatus]}
                  </span>
                </span>
              ) : null}
              {item.informationResponses.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {item.informationResponses.map((response) => (
                    <li key={response.requestId} className="flex flex-wrap items-center gap-2 text-sm text-brand-charcoal">
                      <Link
                        href={`${buildApplicantDetailHref(item.applicantId, { source: "updates", page })}#${informationRequestAnchorId(response.requestId)}`}
                        className="relative z-10 hover:underline focus-visible:underline"
                      >
                        Antwort auf Informationsanfrage
                      </Link>
                      <span className={clsx("inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium", STATE_STYLES.submitted)}>
                        Beantwortet
                      </span>
                      <span className="text-xs text-brand-muted">{formatGermanDateTime(response.answeredAt)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <ul className="flex flex-col gap-2">
                {item.documents.map((doc) => (
                  <li key={doc.documentType} className="flex flex-wrap items-center gap-2 text-sm text-brand-charcoal">
                    <span>{documentLabel(doc.documentType)}</span>
                    <span
                      className={clsx(
                        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
                        STATE_STYLES[doc.state],
                      )}
                    >
                      {STATE_LABELS[doc.state]}
                    </span>
                    <span className="text-xs text-brand-muted">{REASON_LABELS[doc.reason]}</span>
                    {doc.notificationFailed ? (
                      <span className="inline-flex items-center rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800">
                        E-Mail fehlgeschlagen
                      </span>
                    ) : null}
                    {/* Administrators only. Actions apply to this applicant and this requirement only. Both "Erledigt"
                        and "Nicht erforderlich" are offered for every open issue that is not a freshly uploaded document
                        awaiting review (state missing or waiting, i.e. every row labelled "Fehlt"), whether the
                        document was found missing automatically or requested by Office; the database re-checks
                        eligibility. Neither is ever applied automatically. */}
                    {canResolveDocuments && (doc.state === "missing" || doc.state === "waiting") ? (
                      <span className="relative z-10 flex flex-wrap items-start gap-2" data-testid="document-actions">
                        <DocumentCompleteButton
                          applicantId={item.applicantId}
                          requirementId={doc.requirementId}
                          documentLabel={documentLabel(doc.documentType)}
                        />
                        <DocumentNotRequiredButton
                          applicantId={item.applicantId}
                          requirementId={doc.requirementId}
                          documentLabel={documentLabel(doc.documentType)}
                        />
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </span>
            <span className="text-xs text-brand-muted sm:text-sm">
              {item.lastActivityAt ? formatGermanDateTime(item.lastActivityAt) : "–"}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
