import Link from "next/link";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { LohnReviewListItem } from "@/lib/lohn/review-service";

export function lohnApplicantHref(applicantId: string): string {
  return `/lohn/applicants/${applicantId}`;
}

function describe(item: LohnReviewListItem): string {
  if (item.state === "recent") {
    const count = item.newDocumentCount;
    const what = count === 1 ? "1 neues Dokument" : `${count} neue Dokumente`;
    return `${what} · ${formatGermanDateTime(item.activityAt)}`;
  }
  if (item.state === "completed") {
    return `Erledigt ${formatGermanDateTime(item.activityAt)}`;
  }
  return `Exportiert ${formatGermanDateTime(item.activityAt)}`;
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
          href={lohnApplicantHref(item.applicantId)}
          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 outline-none transition hover:bg-brand-bg-secondary/60 focus-visible:bg-brand-bg-secondary/60 sm:px-5"
        >
          <span className="font-medium text-brand-charcoal">{formatApplicantName(item.firstName, item.lastName)}</span>
          <span className="text-xs text-brand-muted">{describe(item)}</span>
        </Link>
      ))}
    </>
  );
}
