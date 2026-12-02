import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { BelehrungTransferResolution } from "@/lib/office/belehrung-transfer-resolution-service";
import { MANUAL_OSH_TRAINING_LABELS } from "@/lib/office/belehrung-osh-manual-types";

/**
 * History of transfer errors an Administrator closed by hand ("Manuell erledigt"). The original error code is
 * kept. These transfers were NOT sent to zvoove; the text says so. Read-only.
 */
export function BelehrungenTransferResolutions({ items }: { items: BelehrungTransferResolution[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="belehrungen-transfer-resolutions">
      <h2 className="text-base font-semibold text-brand-charcoal">Manuell erledigte Übertragungsfehler</h2>
      <ul className="flex flex-col gap-3">
        {items.map((item, index) => (
          <li key={`${item.kind}-${item.resolvedAt}-${index}`} className="text-sm text-brand-charcoal">
            <span className="font-medium">
              {item.kind === "completion"
                ? "Belehrungsnachweis (PDF)"
                : `OSH-Termine${item.training ? `: ${MANUAL_OSH_TRAINING_LABELS[item.training]}` : ""}`}
            </span>{" "}
            – Manuell erledigt, nicht an zvoove übertragen
            <span className="block text-brand-muted">
              {formatGermanDateTime(item.resolvedAt)}
              {item.resolvedByName ? ` · ${item.resolvedByName}` : ""}
              {item.previousErrorCode ? ` · ursprünglicher Fehler: ${item.previousErrorCode}` : ""}
            </span>
            <span className="block text-brand-muted">Grund: {item.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
