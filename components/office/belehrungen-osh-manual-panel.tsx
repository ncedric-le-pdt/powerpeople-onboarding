"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { executeOshExportAction, previewOshExportAction } from "@/app/office/(dashboard)/belehrungen/osh-actions";
import {
  BLOCK_REASON_LABELS,
  MANUAL_OSH_MAX,
  MANUAL_OSH_OUTCOME_LABELS,
  MANUAL_OSH_STATE_LABELS,
  type ManualOshPreviewRowView,
  type ManualOshResultRowView,
} from "@/lib/office/belehrung-osh-manual-types";

export type OshManualRowView = {
  exportId: string;
  /** Employee name for the batch view; omitted on the single-employee page. */
  employee?: string;
  training: string;
  statusLabel: string;
  detail?: string | null;
};

type Step = { kind: "select" } | { kind: "review"; rows: ManualOshPreviewRowView[]; gateOpen: boolean } | { kind: "done"; rows: ManualOshResultRowView[] };

/**
 * Manual / batch zvoove OSH transfer: select -> review (read-only, shows what would happen and why not) ->
 * explicit confirmation -> per-record outcome. Nothing is sent before the confirmation click, and the server
 * re-checks eligibility, branch and gate when it runs.
 */
export function BelehrungenOshManualPanel({ rows, preselect }: { rows: OshManualRowView[]; preselect: boolean }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(preselect ? rows.slice(0, MANUAL_OSH_MAX).map((r) => r.exportId) : []));
  const [step, setStep] = useState<Step>({ kind: "select" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byId = new Map(rows.map((r) => [r.exportId, r]));
  const label = (id: string) => {
    const r = byId.get(id);
    return r ? `${r.employee ? `${r.employee}: ` : ""}${r.training}` : "Datensatz";
  };

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < MANUAL_OSH_MAX) next.add(id);
      return next;
    });
  }

  async function review() {
    setError(null);
    setBusy(true);
    const result = await previewOshExportAction([...selected]);
    setBusy(false);
    if (!result.success) return setError(result.error);
    setStep({ kind: "review", rows: result.rows, gateOpen: result.gateOpen });
  }

  async function confirm() {
    setError(null);
    setBusy(true);
    const result = await executeOshExportAction({ exportIds: [...selected], confirmed: true });
    setBusy(false);
    if (!result.success) return setError(result.error);
    setStep({ kind: "done", rows: result.rows });
    router.refresh();
  }

  const actionable = step.kind === "review" ? step.rows.filter((r) => r.state === "eligible" || r.state === "reconcile").length : 0;

  return (
    <div className="flex flex-col gap-3" data-testid="osh-manual-panel">
      {step.kind === "select" && (
        <>
          <ul className="flex flex-col gap-2">
            {rows.map((r) => (
              <li key={r.exportId} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  id={`osh-${r.exportId}`}
                  checked={selected.has(r.exportId)}
                  onChange={() => toggle(r.exportId)}
                  className="mt-1"
                />
                <label htmlFor={`osh-${r.exportId}`} className="flex flex-col">
                  <span className="font-medium text-brand-charcoal">{label(r.exportId)}</span>
                  <span className="text-brand-muted">{r.statusLabel}</span>
                  {r.detail && <span className="text-brand-muted">{r.detail}</span>}
                </label>
              </li>
            ))}
          </ul>
          <p className="text-xs text-brand-muted">Höchstens {MANUAL_OSH_MAX} Datensätze pro Durchgang.</p>
          <Button type="button" variant="secondary" onClick={review} disabled={busy || selected.size === 0}>
            {busy ? "Wird geprüft…" : "Prüfen (es wird nichts gesendet)"}
          </Button>
        </>
      )}

      {step.kind === "review" && (
        <>
          {!step.gateOpen && (
            <p role="alert" className="text-sm text-red-600">
              Die Übertragung an zvoove ist derzeit nicht aktiviert. Es kann nichts gesendet werden.
            </p>
          )}
          <ul className="flex flex-col gap-2" data-testid="osh-manual-review">
            {step.rows.map((r) => (
              <li key={r.exportId} className="text-sm">
                <span className="font-medium text-brand-charcoal">{label(r.exportId)}</span>
                <span className="block text-brand-muted">{MANUAL_OSH_STATE_LABELS[r.state]}</span>
                {r.blockReason && <span className="block text-brand-muted">{BLOCK_REASON_LABELS[r.blockReason]}</span>}
                {r.automaticAttemptsExhausted && (
                  <span className="block text-brand-muted">Die automatischen Versuche sind aufgebraucht; dies ist ein manueller Neuversuch.</span>
                )}
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button type="button" onClick={confirm} disabled={busy || !step.gateOpen || actionable === 0}>
              {busy ? "Wird übertragen…" : `Bestätigen: ${actionable} Datensatz/Datensätze verarbeiten`}
            </Button>
            <Button type="button" variant="secondary" onClick={() => setStep({ kind: "select" })} disabled={busy}>
              Zurück
            </Button>
          </div>
        </>
      )}

      {step.kind === "done" && (
        <>
          <ul className="flex flex-col gap-2" data-testid="osh-manual-results">
            {step.rows.map((r) => (
              <li key={r.exportId} className="text-sm">
                <span className="font-medium text-brand-charcoal">{label(r.exportId)}</span>
                <span className="block text-brand-muted">{MANUAL_OSH_OUTCOME_LABELS[r.outcome]}</span>
                {!r.audited && r.outcome !== "not_found" && (
                  <span className="block text-red-600">Der Prüfeintrag konnte nicht gespeichert werden.</span>
                )}
              </li>
            ))}
          </ul>
          <Button type="button" variant="secondary" onClick={() => setStep({ kind: "select" })}>
            Fertig
          </Button>
        </>
      )}

      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
