import Link from "next/link";
import { clsx } from "clsx";
import { buildOfficeInvitationListHref, type OfficeInvitationListParams } from "@/lib/office/invitation-list-params";

type InvitationPaginationProps = {
  current: OfficeInvitationListParams;
  totalCount: number;
  pageSize: number;
};

const buttonClassName =
  "inline-flex items-center justify-center rounded-lg px-4 py-2 text-sm font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1";
const enabledClassName = "bg-white text-brand-charcoal ring-1 ring-inset ring-brand-border hover:bg-brand-bg-secondary";
const disabledClassName = "bg-brand-bg-secondary text-brand-muted cursor-not-allowed";

/** Same server-rendered pattern as ExportHistoryPagination, carrying the active search/status filter along. */
export function InvitationPagination({ current, totalCount, pageSize }: InvitationPaginationProps) {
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
          <Link href={buildOfficeInvitationListHref({ ...current, page: current.page - 1 })} className={clsx(buttonClassName, enabledClassName)}>
            Zurück
          </Link>
        ) : (
          <button type="button" disabled className={clsx(buttonClassName, disabledClassName)}>
            Zurück
          </button>
        )}
        {hasNext ? (
          <Link href={buildOfficeInvitationListHref({ ...current, page: current.page + 1 })} className={clsx(buttonClassName, enabledClassName)}>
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
