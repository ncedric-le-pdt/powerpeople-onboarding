import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { PE_DISPLAY_LABELS } from "@/lib/office/belehrung-pe-status-labels";
import type { OfficePeStatus } from "@/lib/office/belehrung-pe-status";

/** Read-only zvoove Personalakte upload state of the Belehrungsnachweis (BEL-P9). */
export function BelehrungenPeStatus({ status }: { status: OfficePeStatus }) {
  return (
    <div className="flex flex-col gap-1" data-testid="belehrungen-pe-status">
      <h2 className="text-base font-semibold text-brand-charcoal">Übertragung in die Personalakte (zvoove)</h2>
      <p className="text-sm text-brand-muted" data-testid="pe-status-text">
        {PE_DISPLAY_LABELS[status.status]}
      </p>
      {status.status === "exported" && status.exportedAt && (
        <p className="text-sm text-brand-muted">Übertragen am {formatGermanDateTime(status.exportedAt)}</p>
      )}
    </div>
  );
}
