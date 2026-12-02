import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { LohnApplicantReview, LohnReviewState } from "@/lib/lohn/review-service";

const STATE_LABELS: Record<LohnReviewState, string> = {
  exported: "Exportiert",
  recent: "Nachreichung offen",
  pending: "Nachreichung offen",
  completed: "Erledigt",
};

const STATE_BACK: Record<LohnReviewState, { href: string; label: string }> = {
  exported: { href: "/lohn/exported", label: "Zurück zu Exportiert" },
  recent: { href: "/lohn/recent", label: "Zurück zu Nachreichung offen" },
  pending: { href: "/lohn/recent", label: "Zurück zu Nachreichung offen" },
  completed: { href: "/lohn/completed", label: "Zurück zu Erledigt" },
};

const STATE_STYLES: Record<LohnReviewState, string> = {
  exported: "bg-brand-pink/10 text-brand-pink",
  recent: "bg-amber-100 text-amber-800",
  pending: "bg-amber-100 text-amber-800",
  completed: "bg-emerald-100 text-emerald-800",
};

type LohnApplicantHeaderProps = {
  review: LohnApplicantReview;
  action: ReactNode;
};

export function LohnApplicantHeader({ review, action }: LohnApplicantHeaderProps) {
  const back = STATE_BACK[review.state];

  return (
    <div className="flex flex-col gap-3">
      <Link
        href={back.href}
        className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-brand-muted outline-none transition hover:text-brand-charcoal focus-visible:ring-2 focus-visible:ring-brand-pink"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        {back.label}
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold text-brand-charcoal">
              {formatApplicantName(review.firstName, review.lastName)}
            </h1>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${STATE_STYLES[review.state]}`}>
              {STATE_LABELS[review.state]}
            </span>
          </div>
          <p className="text-sm text-brand-muted">
            Personalnummer: {review.personalnummer ?? "–"} · Exportiert: {formatGermanDateTime(review.exportedAt)}
          </p>
          {review.lastCompletedAt && (
            <p className="text-sm text-brand-muted">
              Zuletzt erledigt: {formatGermanDateTime(review.lastCompletedAt)}
              {review.lastCompletedByName ? ` (${review.lastCompletedByName})` : ""}
            </p>
          )}
          {review.state === "recent" && (
            <p role="status" className="text-sm font-medium text-amber-800">
              {review.newDocumentCount === 1
                ? "Seit der letzten Erledigung wurde 1 neues Dokument nach Zvoove exportiert."
                : `Seit der letzten Erledigung wurden ${review.newDocumentCount} neue Dokumente nach Zvoove exportiert.`}
            </p>
          )}
        </div>
        {review.state !== "completed" && <div>{action}</div>}
      </div>
    </div>
  );
}
