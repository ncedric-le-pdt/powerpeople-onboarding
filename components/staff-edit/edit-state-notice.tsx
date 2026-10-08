import type { ReactNode } from "react";

type StaffEditStateNoticeProps = {
  /** Why editing is unavailable right now; null when the applicant is editable (nothing is shown then). */
  blockMessage: string | null;
  /** Lohn only: a Lohn correction is newer than the latest Erledigt. */
  lohnChangedAfterCompletion?: boolean;
  /** Slot for the Änderungsverlauf trigger, shown on the same row. */
  historyAction: ReactNode;
};

/**
 * Applicant-level strip above the Bearbeiten sections: the Änderungsverlauf
 * trigger, the reason editing is unavailable (exported / export running /
 * not yet submitted ...), and the "Nach Erledigt geändert" hint. Display
 * only: the database decides on every action.
 */
export function StaffEditStateNotice({
  blockMessage,
  lohnChangedAfterCompletion = false,
  historyAction,
}: StaffEditStateNoticeProps) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1.5">
          {blockMessage && (
            <p
              role="status"
              data-testid="staff-edit-block-message"
              className="rounded-lg bg-brand-bg-secondary px-4 py-2 text-sm text-brand-charcoal"
            >
              {blockMessage}
            </p>
          )}
          {lohnChangedAfterCompletion && (
            <p
              role="status"
              data-testid="changed-after-completion"
              className="w-fit rounded-full bg-amber-50 px-3 py-1 text-xs font-medium text-amber-800"
            >
              Nach Erledigt geändert
            </p>
          )}
        </div>
        {historyAction}
      </div>
    </div>
  );
}
