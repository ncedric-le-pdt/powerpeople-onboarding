import { formatGermanDate } from "@/lib/office/applicant-labels";
import { OSH_DISPLAY_LABELS } from "@/lib/office/belehrung-osh-status-labels";
import type { OfficeOshTrainingStatus } from "@/lib/office/belehrung-osh-status";

const TRAINING_LABELS = {
  sicherheit: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung Infektionsschutz",
} as const;

/** Read-only zvoove OSH transfer state per training (BEL-P5). */
export function BelehrungenOshStatus({ items }: { items: OfficeOshTrainingStatus[] }) {
  return (
    <div className="flex flex-col gap-3" data-testid="belehrungen-osh-status">
      <h2 className="text-base font-semibold text-brand-charcoal">Übertragung an zvoove</h2>
      {items.map((item) => (
        <dl key={item.training} className="flex flex-col gap-1">
          <dt className="text-sm font-semibold text-brand-charcoal">{TRAINING_LABELS[item.training]}</dt>
          <dd className="text-sm text-brand-muted" data-testid={`osh-status-${item.training}`}>
            {OSH_DISPLAY_LABELS[item.status]}
          </dd>
          {item.validFrom && item.validTo && (
            <dd className="text-sm text-brand-muted">
              Gültig {formatGermanDate(item.validFrom)} bis {formatGermanDate(item.validTo)}
            </dd>
          )}
        </dl>
      ))}
    </div>
  );
}
