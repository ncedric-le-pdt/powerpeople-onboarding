import { CompletionExportRetryButton } from "@/components/belehrungen/completion-export-retry-button";
import {
  COMPLETION_EXPORT_STATUS_LABELS,
  completionExportDetail,
} from "@/lib/office/belehrung-completion-export-labels";
import type { OfficeCompletionExport } from "@/lib/zvoove/outbound/completion-export-rpc";

function formatDateTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" });
}

/**
 * Read-only zvoove transfer state of the Belehrungsnachweis PDF (BEL-CX) with a manual retry for eligible
 * failures. The completed Belehrung and its PDF stay visible whatever this says.
 */
export function BelehrungenCompletionExportStatus({ applicantId, view }: { applicantId: string; view: OfficeCompletionExport }) {
  const detail = completionExportDetail(view);
  const lastAttempt = formatDateTime(view.lastAttemptAt);
  const exportedAt = formatDateTime(view.exportedAt);
  return (
    <div className="flex flex-col gap-2" data-testid="belehrungen-completion-export-status">
      <h2 className="text-base font-semibold text-brand-charcoal">Belehrungsnachweis in zvoove</h2>
      <p className="text-sm font-semibold text-brand-charcoal" data-testid="completion-export-status">
        {COMPLETION_EXPORT_STATUS_LABELS[view.status]}
      </p>
      {detail && (
        <p className="text-sm text-brand-muted" data-testid="completion-export-detail">
          {detail}
        </p>
      )}
      {exportedAt && <p className="text-sm text-brand-muted">Übertragen am {exportedAt}</p>}
      {lastAttempt && view.status !== "exported" && <p className="text-sm text-brand-muted">Letzter Versuch: {lastAttempt}</p>}
      {view.canRetry && <CompletionExportRetryButton applicantId={applicantId} />}
    </div>
  );
}
