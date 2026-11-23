import Link from "next/link";
import { HighlightedName } from "@/components/office/find-in-table";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { LohnReviewListItem } from "@/lib/lohn/review-service";

export function lohnApplicantHref(applicantId: string): string {
  return `/lohn/applicants/${applicantId}`;
}

function newDocumentLabel(count: number): string {
  return count === 1 ? "1 neues Dokument" : `${count} neue Dokumente`;
}

function describe(item: LohnReviewListItem): string {
  if (item.state === "completed") {
    return `Erledigt ${formatGermanDateTime(item.activityAt)}`;
  }
  return `Exportiert ${formatGermanDateTime(item.activityAt)}`;
}

function RowMeta({ item }: { item: LohnReviewListItem }) {
  if (item.state !== "recent") {
    return <span className="text-xs text-brand-muted">{describe(item)}</span>;
  }
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-brand-muted">
      <span
        data-testid="lohn-new-documents-badge"
        className="whitespace-nowrap rounded-full bg-brand-pink/10 px-2.5 py-0.5 text-xs font-semibold text-brand-pink ring-1 ring-inset ring-brand-pink/30"
      >
        {newDocumentLabel(item.newDocumentCount)}
      </span>
      <span aria-hidden="true">·</span>
      <span>{formatGermanDateTime(item.activityAt)}</span>
    </span>
  );
}

type LohnReviewRowsProps = {
  items: LohnReviewListItem[];
};

/** One link row per applicant — shared by the dashboard sections and the full lists. */
export function LohnReviewRows({ items }: LohnReviewRowsProps) {
  return (
    <>
      {items.map((item) => (
        <Link
          key={item.applicantId}
          data-record-id={item.applicantId}
          href={lohnApplicantHref(item.applicantId)}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <span className="flex flex-col">
            <span className="font-medium text-brand-charcoal">
              <HighlightedName text={formatApplicantName(item.firstName, item.lastName)} />
            </span>
            {item.personalnummer ? (
              <span className="text-xs text-brand-muted">Personalnummer: {item.personalnummer}</span>
            ) : null}
          </span>
          <RowMeta item={item} />
        </Link>
      ))}
    </>
  );
}
