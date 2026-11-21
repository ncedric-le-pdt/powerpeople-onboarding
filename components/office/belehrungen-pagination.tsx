import Link from "next/link";
import { clsx } from "clsx";
import { buildBelehrungenHref, OFFICE_BELEHRUNGEN_PATH, type BelehrungenAnyView } from "@/lib/office/belehrungen-types";

type BelehrungenPaginationProps = {
  view: BelehrungenAnyView;
  page: number;
  totalCount: number;
  pageSize: number;
  /** Section the links point at: Office by default, /lohn/belehrungen for Lohn. */
  basePath?: string;
};

const buttonClassName =
  "inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1";
const enabledClassName = "bg-white text-brand-charcoal ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary";
const disabledClassName = "bg-brand-bg-secondary text-brand-muted cursor-not-allowed";

// Same server-rendered pattern as ExportHistoryPagination, but links are
// built with buildBelehrungenHref so the `view` param is preserved
// alongside `page`.
export function BelehrungenPagination({ view, page, totalCount, pageSize, basePath = OFFICE_BELEHRUNGEN_PATH }: BelehrungenPaginationProps) {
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
          <Link href={buildBelehrungenHref(view, page - 1, basePath)} className={clsx(buttonClassName, enabledClassName)}>
            Zurück
          </Link>
        ) : (
          <button type="button" disabled className={clsx(buttonClassName, disabledClassName)}>
            Zurück
          </button>
        )}
        {hasNext ? (
          <Link href={buildBelehrungenHref(view, page + 1, basePath)} className={clsx(buttonClassName, enabledClassName)}>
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
