import { formatGermanDate, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeBelehrungProgress } from "@/lib/office/belehrungen-types";

const STAGE_LABELS = {
  sicherheit: "Sicherheitsbelehrung",
  folgebelehrung: "Folgebelehrung Infektionsschutz",
} as const;

/**
 * Read-only completion record. "Video bis zum Ende abgespielt" is the
 * recorded playback event; it is deliberately not worded as "angesehen".
 * No answers exist to show: they are never stored.
 */
export function BelehrungenProgressCard({ progress }: { progress: OfficeBelehrungProgress }) {
  return (
    <div className="flex flex-col gap-4" data-testid="belehrungen-progress">
      <h2 className="text-base font-semibold text-brand-charcoal">Fortschritt</h2>
      {progress.stages.map((stage) => (
        <dl key={stage.stage} className="flex flex-col gap-1">
          <dt className="text-sm font-semibold text-brand-charcoal">{STAGE_LABELS[stage.stage]}</dt>
          <dd className="text-sm text-brand-muted">
            Video bis zum Ende abgespielt: {stage.videoEndedAt ? formatGermanDateTime(stage.videoEndedAt) : "noch nicht"}
          </dd>
          <dd className="text-sm text-brand-muted">
            Fragen bestanden: {stage.passedAt ? formatGermanDateTime(stage.passedAt) : "noch nicht"}
            {stage.attemptCount > 0 ? ` (${stage.attemptCount} ${stage.attemptCount === 1 ? "Versuch" : "Versuche"})` : ""}
          </dd>
          <dd className="text-sm text-brand-muted">
            Version: Video {stage.videoVersion}, Fragen {stage.questionSetVersion}
            {stage.renewalDueOn ? ` · Erneuerung fällig: ${formatGermanDate(stage.renewalDueOn)}` : ""}
          </dd>
        </dl>
      ))}
      {progress.submittedAt && (
        <p className="text-sm font-semibold text-brand-charcoal">
          Verbindlich abgegeben: {formatGermanDateTime(progress.submittedAt)}
        </p>
      )}
    </div>
  );
}
