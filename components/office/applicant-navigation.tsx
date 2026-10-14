import Link from "next/link";
import { clsx } from "clsx";
import { ChevronLeft, ChevronRight } from "lucide-react";

type ApplicantNavigationProps = {
  previousHref: string | null;
  nextHref: string | null;
  position: number | null;
  totalCount: number;
};

const buttonClassName =
  "inline-flex min-h-10 items-center justify-center gap-1 rounded-lg px-3 py-2 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1";
const enabledClassName = "bg-white text-brand-charcoal ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary";
const disabledClassName = "bg-brand-bg-secondary text-brand-muted cursor-not-allowed";

// Both links are deliberately prefetch={false}. With default prefetching,
// the two neighbours' detail pages (each a heavy, dynamic RSC render) are
// fetched speculatively as soon as the controls are in view, and those
// requests race with the click navigation in the production client
// router. Under load that intermittently left the detail page's content
// area permanently blank (the URL and shell updated, the page segment
// never rendered), and in one observed case showed another route's
// content. Fetching only on click removes the race at no visible cost.
/**
 * Previous/Next applicant controls for the detail page, walking the
 * list the applicant was opened from. Fully server-rendered, same
 * pattern as ApplicantPagination: a real link when navigable, a real
 * <button disabled> at the first/last applicant, so the boundary is a
 * genuinely non-interactive control rather than a link that only looks
 * inert.
 */
export function ApplicantNavigation({ previousHref, nextHref, position, totalCount }: ApplicantNavigationProps) {
  const previousContent = (
    <>
      <ChevronLeft className="size-4" aria-hidden="true" />
      Vorherige
    </>
  );
  const nextContent = (
    <>
      Nächste
      <ChevronRight className="size-4" aria-hidden="true" />
    </>
  );

  return (
    <nav aria-label="Bewerber:innen-Navigation" className="flex items-center gap-2">
      {previousHref ? (
        <Link
          href={previousHref}
          prefetch={false}
          aria-label="Vorherige Bewerber:in öffnen"
          className={clsx(buttonClassName, enabledClassName)}
        >
          {previousContent}
        </Link>
      ) : (
        <button
          type="button"
          disabled
          aria-label="Vorherige Bewerber:in öffnen"
          className={clsx(buttonClassName, disabledClassName)}
        >
          {previousContent}
        </button>
      )}
      {position !== null && (
        <span className="whitespace-nowrap px-1 text-sm text-brand-muted">
          {position} von {totalCount}
        </span>
      )}
      {nextHref ? (
        <Link href={nextHref} prefetch={false} aria-label="Nächste Bewerber:in öffnen" className={clsx(buttonClassName, enabledClassName)}>
          {nextContent}
        </Link>
      ) : (
        <button
          type="button"
          disabled
          aria-label="Nächste Bewerber:in öffnen"
          className={clsx(buttonClassName, disabledClassName)}
        >
          {nextContent}
        </button>
      )}
    </nav>
  );
}
