import { HighlightedName } from "@/components/office/find-in-table";
import Link from "next/link";
import { buildApplicantDetailHref } from "@/lib/office/applicant-navigation";
import {
  formatApplicantName,
  formatDocumentReminderStatusLabel,
  formatDocumentReminderTriggeredBy,
  formatDocumentReminderTypeLabel,
  formatGermanDateTime,
} from "@/lib/office/applicant-labels";
import type { OfficeDocumentReminderHistoryListItem } from "@/lib/office/document-reminder-service";

type DocumentReminderHistoryTableProps = {
  items: OfficeDocumentReminderHistoryListItem[];
  /** Current page of /office/communication-history, so the detail page can return to it. */
  page?: number;
};

/** Every communication type gets its own pill color so the three can be told apart at a glance. */
const TYPE_BADGE_CLASSNAMES: Record<OfficeDocumentReminderHistoryListItem["reminderType"], string> = {
  office_missing_documents_request: "bg-violet-50 text-violet-700",
  automatic_reminder: "bg-amber-50 text-amber-800",
  invitation_reminder: "bg-sky-50 text-sky-700",
};

const STATUS_BADGE_CLASSNAMES: Record<OfficeDocumentReminderHistoryListItem["status"], string> = {
  sent: "bg-emerald-50 text-emerald-700",
  claimed: "bg-brand-bg-secondary text-brand-muted",
  failed: "bg-red-50 text-red-700",
};

/**
 * Global (cross-applicant) Kommunikationsverlauf table — the
 * /office/communication-history counterpart to
 * DocumentReminderHistoryDialog's own per-applicant list, same
 * underlying applicant_document_reminders data via a different,
 * paginated RPC (office_list_document_reminder_history). Newest first
 * is enforced by the RPC itself, not here. Mirrors ExportHistoryTable's
 * exact structure/conventions: the applicant name links to that
 * applicant's own detail page, and the only "raw id" this table ever
 * surfaces is applicantId as a link target (href), never rendered as
 * visible text.
 */
export function DocumentReminderHistoryTable({ items, page = 1 }: DocumentReminderHistoryTableProps) {
  return (
    <div className="relative overflow-x-auto rounded-2xl border border-brand-border bg-white">
      <table className="w-full min-w-[1100px] text-left text-sm">
        <thead className="border-b border-brand-border bg-brand-bg-secondary text-xs uppercase tracking-wide text-brand-muted">
          <tr>
            <th scope="col" className="px-4 py-3">
              Datum/Uhrzeit
            </th>
            <th scope="col" className="px-4 py-3">
              Bewerber:in
            </th>
            <th scope="col" className="px-4 py-3">
              Art
            </th>
            <th scope="col" className="px-4 py-3">
              Empfänger
            </th>
            <th scope="col" className="px-4 py-3">
              Status
            </th>
            <th scope="col" className="px-4 py-3">
              Angeforderte/fehlende Dokumente
            </th>
            <th scope="col" className="px-4 py-3">
              Ausgelöst durch
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {items.map((item) => {
            const applicantName = formatApplicantName(item.firstName, item.lastName);
            return (
              <tr key={item.reminderId} data-record-id={item.reminderId} className="hover:bg-brand-bg-secondary/60">
                <td className="whitespace-nowrap px-4 py-3 text-brand-muted">
                  {formatGermanDateTime(item.createdAt)}
                </td>
                <td className="px-4 py-3 font-medium text-brand-charcoal">
                  <Link
                    href={buildApplicantDetailHref(item.applicantId, { source: "communication-history", page })}
                    className="text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1"
                  >
                    <HighlightedName text={applicantName} />
                  </Link>
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  <span
                    className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${TYPE_BADGE_CLASSNAMES[item.reminderType]}`}
                  >
                    {formatDocumentReminderTypeLabel(item.reminderType)}
                  </span>
                </td>
                <td className="px-4 py-3 text-brand-muted">{item.recipientEmail}</td>
                <td className="px-4 py-3">
                  <span
                    className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASSNAMES[item.status]}`}
                  >
                    {formatDocumentReminderStatusLabel(item.status)}
                  </span>
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {item.reminderType === "invitation_reminder" ? "–" : item.missingDocumentLabels.join(", ")}
                </td>
                <td className="px-4 py-3 text-brand-muted">
                  {formatDocumentReminderTriggeredBy(item.reminderType, item.sentByName)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
