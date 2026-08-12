import Link from "next/link";
import { DashboardSection } from "@/components/office/dashboard-section";
import { formatApplicantName, formatAttentionReasonLabel, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import type { OfficeAttentionItem } from "@/lib/office/dashboard-service";

type DashboardAttentionSectionProps = {
  items: OfficeAttentionItem[];
};

/**
 * "Benötigt Aufmerksamkeit" (Ticket 5.13.5 §4) — each row: applicant
 * name, reason, relevant timestamp, link to detail. The optional detail
 * line (rejection reason, or the rejected document's type) is extra
 * context beyond the ticket's minimum row shape, not a new category —
 * only rendered when the RPC actually returned one.
 */
export function DashboardAttentionSection({ items }: DashboardAttentionSectionProps) {
  return (
    <DashboardSection
      title="Benötigt Aufmerksamkeit"
      emptyMessage="Aktuell keine offenen Aufgaben."
      isEmpty={items.length === 0}
    >
      {items.map((item) => (
        <Link
          key={`${item.applicantId}-${item.reason}`}
          href={`/office/applicants/${item.applicantId}`}
          className="flex flex-col gap-0.5 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <span className="font-medium text-brand-charcoal">
              {formatApplicantName(item.firstName, item.lastName)}
            </span>
            <span className="text-xs text-brand-muted">{formatGermanDateTime(item.occurredAt)}</span>
          </div>
          <span className="text-sm text-brand-muted">
            {formatAttentionReasonLabel(item.reason)}
            {item.documentType ? ` — ${formatDocumentTypeLabel(item.documentType)}` : ""}
          </span>
          {item.detail && <span className="text-sm text-brand-muted">„{item.detail}“</span>}
        </Link>
      ))}
    </DashboardSection>
  );
}
