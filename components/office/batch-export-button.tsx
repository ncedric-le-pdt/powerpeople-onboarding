"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { describeResult, SEVERITY_STYLES, type ResultDisplay } from "@/components/office/zvoove-export-actions";
import { exportApplicantToZvooveAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeZvooveExportResult } from "@/lib/office/zvoove-export-service";

export type BatchExportSelection = {
  applicantId: string;
  displayName: string;
};

type BatchExportButtonProps = {
  selectedApplicants: BatchExportSelection[];
  /**
   * Called with the ids whose applicant transfer succeeded (including
   * "exported, documents need attention") so the caller can drop them
   * from the selection; failed applicants stay selected for a retry.
   */
  onTransferred?: (applicantIds: string[]) => void;
};

const CALL_FAILED_MESSAGE =
  "Die Übertragung konnte nicht bestätigt werden. Der aktuelle Status wird geladen — bitte prüfen Sie den Bewerber, bevor Sie es erneut versuchen.";

// "exported" and "documents_need_attention" are both a successful
// applicant transfer (the applicant is now exported); the second one
// additionally has document transfers that still need attention.
// Only "failed" means the applicant itself was not transferred.
type ItemOutcome = "exported" | "documents_need_attention" | "failed";

type ItemDisplay = { applicantId: string; displayName: string; outcome: ItemOutcome; display: ResultDisplay };

function buttonLabel(count: number): string {
  return `${count} Bewerber an zvoove übertragen`;
}

function outcomeOf(result: OfficeZvooveExportResult): ItemOutcome {
  if (!result.success) {
    return "failed";
  }
  return result.code === "exported_documents_need_attention" ? "documents_need_attention" : "exported";
}

function summarize(items: ItemDisplay[]): { message: string; severity: "success" | "warning" | "error" } {
  const failed = items.filter((item) => item.outcome === "failed").length;
  const needAttention = items.filter((item) => item.outcome === "documents_need_attention").length;
  const transferred = items.length - failed;

  let message = `${transferred} von ${items.length} Bewerber${items.length === 1 ? "" : "n"} erfolgreich an zvoove übertragen.`;
  if (needAttention > 0) {
    message += ` Bei ${needAttention} davon müssen Dokumente geprüft werden.`;
  }
  if (failed > 0) {
    message += ` ${failed} Übertragung${failed === 1 ? "" : "en"} fehlgeschlagen.`;
  }

  const severity = failed > 0 ? "error" : needAttention > 0 ? "warning" : "success";
  return { message, severity };
}

/**
 * The large bulk action on the applicant list's "Exportbereit"
 * selection: transfers the selected applicants to Zvoove one at a time
 * through exportApplicantToZvooveAction — the exact Server Action
 * behind the detail page's "An zvoove übertragen" button. It does not
 * download documents; that stays on the applicant detail page only.
 *
 * One Server Action call per applicant, strictly sequential: each
 * request is as long as a single detail-page export (profile plus every
 * currently verified document), never the sum of the whole selection,
 * so a large selection cannot run into a request/proxy timeout midway
 * through a document upload. Every call independently re-verifies the
 * Office session and goes through zvoove_export_acquire_claim (branch,
 * export_ready, one active claim per applicant); the browser only ever
 * sends an applicant id. Missing/rejected/unverified documents never
 * block the applicant — that is the single-applicant path's own rule.
 *
 * The summary keeps three outcomes apart — transferred, transferred
 * but documents need attention, and failed — so a partial batch is
 * never shown as a full success, and a transferred applicant is never
 * shown as a failure. A call that throws claims no outcome for that
 * applicant; the page is refreshed so the authoritative state shows.
 *
 * No automatic retry. A manual retry of the same selection is safe: an
 * applicant already exported is no longer export_ready and is refused
 * by the claim instead of being exported twice.
 */
export function BatchExportButton({ selectedApplicants, onTransferred }: BatchExportButtonProps) {
  const router = useRouter();
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [items, setItems] = useState<ItemDisplay[] | null>(null);

  const isSubmitting = progress !== null;
  const selectedCount = selectedApplicants.length;

  async function handleBatchExport() {
    // Deduplicated so one click never starts two exports for the same applicant.
    const submitted = Array.from(new Map(selectedApplicants.map((item) => [item.applicantId, item])).values());
    setItems(null);
    setProgress({ done: 0, total: submitted.length });

    const results: ItemDisplay[] = [];
    let anyCallFailed = false;
    for (const applicant of submitted) {
      let display: ResultDisplay;
      let outcome: ItemOutcome;
      try {
        const result = await exportApplicantToZvooveAction(applicant.applicantId);
        display = describeResult(result);
        outcome = outcomeOf(result);
      } catch {
        anyCallFailed = true;
        display = { message: CALL_FAILED_MESSAGE, severity: "error", shouldRefresh: true };
        outcome = "failed";
      }
      results.push({ applicantId: applicant.applicantId, displayName: applicant.displayName, outcome, display });
      setProgress({ done: results.length, total: submitted.length });
    }

    setItems(results);
    setProgress(null);

    const transferredIds = results.filter((item) => item.outcome !== "failed").map((item) => item.applicantId);
    if (transferredIds.length > 0) {
      onTransferred?.(transferredIds);
    }
    if (anyCallFailed || results.some((item) => item.display.shouldRefresh)) {
      router.refresh();
    }
  }

  return (
    <div className="flex flex-col items-start gap-1.5 sm:items-end">
      <Button type="button" onClick={handleBatchExport} disabled={selectedCount === 0 || isSubmitting}>
        {progress
          ? `Wird an Zvoove übertragen… (${progress.done} von ${progress.total})`
          : buttonLabel(selectedCount)}
      </Button>
      {items && <BatchResults items={items} />}
    </div>
  );
}

function BatchResults({ items }: { items: ItemDisplay[] }) {
  const summary = summarize(items);
  return (
    <div className="flex flex-col items-start gap-1 text-sm sm:items-end">
      <p
        role={summary.severity === "error" ? "alert" : "status"}
        className={`font-medium ${SEVERITY_STYLES[summary.severity]}`}
      >
        {summary.message}
      </p>
      <ul aria-label="Ergebnis der zvoove-Übertragung" className="flex flex-col gap-0.5 sm:text-right">
        {items.map((item) => (
          <li key={item.applicantId} data-outcome={item.outcome}>
            <span className={SEVERITY_STYLES[item.display.severity]}>
              <span className="font-medium">{item.displayName}:</span> {item.display.message}
            </span>
            {item.display.secondary && (
              <span className={`block ${SEVERITY_STYLES[item.display.secondary.severity]}`}>
                {item.display.secondary.message}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
