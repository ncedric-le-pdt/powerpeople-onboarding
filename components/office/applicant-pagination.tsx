import Link from "next/link";
import { clsx } from "clsx";
import { buildApplicantListHref, type ApplicantListParams } from "@/lib/office/applicant-list-params";

type ApplicantPaginationProps = {
  current: ApplicantListParams;
  totalCount: number;
  pageSize: number;
};

const buttonClassName =
  "inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1";
const enabledClassName = "bg-white text-brand-charcoal ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary";
const disabledClassName = "bg-brand-bg-secondary text-brand-muted cursor-not-allowed";

/**
 * Fully server-rendered: Zurück/Weiter are real <a> elements (via
 * next/link) when navigable, so pagination needs no client JS at all.
 * When there is no previous/next page, a real <button disabled> is
 * rendered instead of a Link — a disabled anchor isn't a real DOM
 * state, so this is the only way to make "no previous/next page" a
 * genuinely non-interactive, non-focusable control rather than a link
 * that merely looks inert.
 */
export function ApplicantPagination({ current, totalCount, pageSize }: ApplicantPaginationProps) {
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const hasPrevious = current.page > 1;
  const hasNext = current.page < totalPages;

  return (
    <div className="flex flex-col items-center justify-between gap-3 border-t border-brand-border px-4 py-3 sm:flex-row">
      <p className="text-sm text-brand-muted">
        Seite {current.page} von {totalPages} · {totalCount} {totalCount === 1 ? "Ergebnis" : "Ergebnisse"}
      </p>
      <div className="flex gap-2">
        {hasPrevious ? (
          <Link
            href={buildApplicantListHref(current, { page: current.page - 1 })}
            className={clsx(buttonClassName, enabledClassName)}
          >
            Zurück
          </Link>
        ) : (
          <button type="button" disabled className={clsx(buttonClassName, disabledClassName)}>
            Zurück
          </button>
        )}
        {hasNext ? (
          <Link
            href={buildApplicantListHref(current, { page: current.page + 1 })}
            className={clsx(buttonClassName, enabledClassName)}
          >
            Weiter
          </Link>
        ) : (
          <button type="button" disabled className={clsx(buttonClassName, disabledClassName)}>
            Weiter
          </button>
        )}
      </div>
    </div>
  );
}
