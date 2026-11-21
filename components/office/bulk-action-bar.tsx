import { Button } from "@/components/ui/button";

export type BulkAction = {
  key: string;
  label: string;
  /** Shown next to the button whenever the action is unavailable. */
  disabledReason: string;
};

type BulkActionBarProps = {
  selectedCount: number;
  actions: BulkAction[];
  /** Hooks the selected-count text up to the table for screen readers. */
  describedById?: string;
};

/**
 * Selected-count and bulk actions of a selectable table. In this version every action is permanently
 * unavailable: the buttons are disabled, carry no handler and call nothing. A future authorized workflow adds
 * an `onRun`/enabled state here without touching the selection system.
 */
export function BulkActionBar({ selectedCount, actions, describedById = "bulk-action-status" }: BulkActionBarProps) {
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-brand-border bg-white px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <p id={describedById} aria-live="polite" data-testid="selection-count" className="text-sm font-medium text-brand-charcoal">
        {selectedCount === 0 ? "Keine Person ausgewählt" : selectedCount === 1 ? "1 Person ausgewählt" : `${selectedCount} Personen ausgewählt`}
      </p>
      <div className="flex flex-col gap-2 sm:items-end">
        {actions.map((action) => (
          <div key={action.key} className="flex flex-col gap-1 sm:items-end">
            <Button
              type="button"
              variant="secondary"
              disabled
              aria-describedby={`${describedById}-${action.key}-reason`}
              data-testid={`bulk-action-${action.key}`}
            >
              {action.label} ({selectedCount})
            </Button>
            <p id={`${describedById}-${action.key}-reason`} data-testid={`bulk-action-${action.key}-reason`} className="max-w-md text-xs text-brand-muted sm:text-right">
              {action.disabledReason}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}
