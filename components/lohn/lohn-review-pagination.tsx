import Link from "next/link";
import { clsx } from "clsx";

type LohnReviewPaginationProps = {
  basePath: string;
  page: number;
  totalCount: number;
  pageSize: number;
  search?: string | null;
  /** Query parameter that carries this table's page (default "page"). */
  pageParam?: string;
  /** Other query parameters to keep (e.g. the page of a second table on the same route). */
  preserve?: Record<string, string>;
};

const buttonClassName =
  "inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1";
const enabledClassName = "bg-white text-brand-charcoal ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary";
const disabledClassName = "bg-brand-bg-secondary text-brand-muted cursor-not-allowed";

export function LohnReviewPagination({ basePath, page, totalCount, pageSize, search, pageParam = "page", preserve }: LohnReviewPaginationProps) {
  const hrefFor = (target: number) => {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    for (const [key, value] of Object.entries(preserve ?? {})) params.set(key, value);
    if (target > 1) params.set(pageParam, String(target));
    const query = params.toString();
    return query ? `${basePath}?${query}` : basePath;
  };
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
            href={hrefFor(page - 1)}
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
          <Link href={hrefFor(page + 1)} className={clsx(buttonClassName, enabledClassName)}>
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
