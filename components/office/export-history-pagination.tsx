import Link from "next/link";
import { clsx } from "clsx";

type ExportHistoryPaginationProps = {
  page: number;
  totalCount: number;
  pageSize: number;
  /** Route the `?page=N` links point to; defaults to the Exportverlauf page. */
  basePath?: string;
};

const buttonClassName =
  "inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1";
const enabledClassName = "bg-white text-brand-charcoal ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary";
const disabledClassName = "bg-brand-bg-secondary text-brand-muted cursor-not-allowed";

/**
 * Same fully-server-rendered pattern as ApplicantPagination — real
 * `<a>` links via next/link when navigable, a genuinely non-interactive
 * `<button disabled>` otherwise. Simpler than ApplicantPagination on
 * purpose: this page has exactly one query param (`page`), no
 * filters/sort to preserve, so there's no need for
 * buildApplicantListHref's own general-purpose "apply overrides on top
 * of every other param" logic — a plain `?page=N` is the whole URL
 * contract here.
 */
export function ExportHistoryPagination({ page, totalCount, pageSize, basePath = "/office/export-history" }: ExportHistoryPaginationProps) {
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const hasPrevious = page > 1;
  const hasNext = page < totalPages;

  return (
    <div className="flex flex-col items-center justify-between gap-3 border-t border-brand-border px-4 py-3 sm:flex-row">
      <p className="text-sm text-brand-muted">
        Seite {page} von {totalPages} · {totalCount} {totalCount === 1 ? "Ergebnis" : "Ergebnisse"}
      </p>
      <div className="flex gap-2">
        {hasPrevious ? (
          <Link
            href={page - 1 <= 1 ? basePath : `${basePath}?page=${page - 1}`}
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
          <Link href={`${basePath}?page=${page + 1}`} className={clsx(buttonClassName, enabledClassName)}>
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
