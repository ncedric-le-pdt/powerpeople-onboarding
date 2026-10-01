import { clsx } from "clsx";
import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import { formatApplicantName, formatGermanDateTime, OFFICE_WORKFLOW_STATUS_LABELS } from "@/lib/office/applicant-labels";
import type { OfficeDocumentUpdateItem, OfficeDocumentUpdateState } from "@/lib/office/dashboard-service";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";

type DashboardDocumentUpdatesSectionProps = {
  items: OfficeDocumentUpdateItem[];
};

const STATE_LABELS: Record<OfficeDocumentUpdateState, string> = {
  waiting: "Nachreichung offen",
  submitted: "Nachgereicht",
};

const STATE_STYLES: Record<OfficeDocumentUpdateState, string> = {
  waiting: "bg-orange-100 text-orange-800",
  submitted: "bg-purple-100 text-purple-800",
};

function documentLabel(documentType: string): string {
  return DOCUMENT_REQUIREMENT_DEFINITIONS.find((d) => d.documentType === documentType)?.label ?? documentType;
}

/**
 * "Aktualisierung" — one row per applicant with documents in Nachreichung,
 * regardless of their workflow status (an exported applicant appears too).
 * Per document: "Nachreichung offen" (waiting for the applicant) or
 * "Nachgereicht" (replacement uploaded, Office must review); a failed
 * notification email is flagged so Office can retry it on the detail page.
 * Rows needing review come first (ordered by the database).
 */
export function DashboardDocumentUpdatesSection({ items }: DashboardDocumentUpdatesSectionProps) {
  return (
    <div id="aktualisierung" className="scroll-mt-4">
      <DashboardSection
        title="Aktualisierung"
        emptyMessage="Aktuell keine Dokumente in Nachreichung."
        isEmpty={items.length === 0}
      >
        {items.map((item) => (
          <Link
            key={item.applicantId}
            href={buildApplicantDetailHref(item.applicantId, null)}
            className="flex flex-col gap-2 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
          >
            <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="font-medium text-brand-charcoal">{formatApplicantName(item.firstName, item.lastName)}</span>
              {item.lastActivityAt ? (
                <span className="text-xs text-brand-muted">{formatGermanDateTime(item.lastActivityAt)}</span>
              ) : null}
            </span>
            {item.documents.length === 0 && item.manualWorkflowStatus ? (
              <span className="text-sm text-brand-charcoal">
                <span
                  className={clsx(
                    "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
                    item.manualWorkflowStatus === "supplied" ? STATE_STYLES.submitted : STATE_STYLES.waiting,
                  )}
                >
                  {OFFICE_WORKFLOW_STATUS_LABELS[item.manualWorkflowStatus]}
                </span>
              </span>
            ) : null}
            <ul className="flex flex-col gap-1">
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
                  {doc.notificationFailed ? (
                    <span className="inline-flex items-center rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800">
                      E-Mail fehlgeschlagen
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </Link>
        ))}
      </DashboardSection>
    </div>
  );
}
