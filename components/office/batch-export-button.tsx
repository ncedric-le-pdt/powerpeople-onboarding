"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { describeResult, SEVERITY_STYLES, type ResultDisplay } from "@/components/office/zvoove-export-actions";
import { exportApplicantsToZvooveAction } from "@/app/office/(dashboard)/applicants/actions";

export type BatchExportSelection = {
  applicantId: string;
  displayName: string;
};

type BatchExportButtonProps = {
  selectedApplicants: BatchExportSelection[];
};

const NOT_AUTHORIZED_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const INVALID_REQUEST_MESSAGE = "Die Auswahl ist ungültig. Bitte laden Sie die Seite neu und wählen Sie erneut aus.";
const INTERRUPTED_MESSAGE =
  "Die Übertragung konnte nicht vollständig bestätigt werden. Der aktuelle Status wird geladen — bitte prüfen Sie die Bewerber:innen, bevor Sie es erneut versuchen.";

type ItemDisplay = { applicantId: string; displayName: string; success: boolean; display: ResultDisplay };

type BatchDisplay =
  | { kind: "error"; message: string }
  | { kind: "results"; items: ItemDisplay[] };

function buttonLabel(count: number): string {
  return `${count} Bewerber an zvoove übertragen`;
}

function summaryMessage(items: ItemDisplay[]): string {
  const succeeded = items.filter((item) => item.success).length;
  const failed = items.length - succeeded;
  const base = `${succeeded} von ${items.length} Bewerber${items.length === 1 ? "" : "n"} erfolgreich an zvoove übertragen.`;
  return failed === 0 ? base : `${base} ${failed} Übertragung${failed === 1 ? "" : "en"} fehlgeschlagen.`;
}

/**
 * The large bulk action on the applicant list's "Exportbereit"
 * selection: transfers every selected applicant to Zvoove through
 * exportApplicantsToZvooveAction, which runs the existing single-
 * applicant export (the same one behind the detail page's
 * "An zvoove übertragen" button) once per applicant. It no longer
 * downloads documents — that stays on the applicant detail page only.
 *
 * Only applicant ids are sent; branch and Office user come from the
 * verified session server-side. Each applicant gets its own result
 * line using the detail page's own wording, and the summary never
 * reports the batch as successful when any single transfer failed.
 *
 * No automatic retry: one Server Action call per click, disabled while
 * in flight. A retry of the same selection is safe — an applicant
 * already exported is no longer export_ready and is rejected by the
 * claim RPC instead of being exported twice.
 */
export function BatchExportButton({ selectedApplicants }: BatchExportButtonProps) {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [display, setDisplay] = useState<BatchDisplay | null>(null);

  const selectedCount = selectedApplicants.length;

  async function handleBatchExport() {
    setDisplay(null);
    setIsSubmitting(true);
    const submitted = selectedApplicants;

    try {
      const result = await exportApplicantsToZvooveAction(submitted.map((item) => item.applicantId));

      if (result.status === "rejected") {
        setDisplay({
          kind: "error",
          message: result.code === "not_authorized" ? NOT_AUTHORIZED_MESSAGE : INVALID_REQUEST_MESSAGE,
        });
        return;
      }

      const names = new Map(submitted.map((item) => [item.applicantId, item.displayName]));
      const items = result.items.map((item) => ({
        applicantId: item.applicantId,
        displayName: names.get(item.applicantId) ?? "Bewerber:in",
        success: item.result.success,
        display: describeResult(item.result),
      }));
      setDisplay({ kind: "results", items });

      if (items.some((item) => item.display.shouldRefresh)) {
        router.refresh();
      }
    } catch {
      // The request may have reached the server and exported some
      // applicants before failing — never claim either outcome; reload
      // the authoritative state instead.
      setDisplay({ kind: "error", message: INTERRUPTED_MESSAGE });
      router.refresh();
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1.5 sm:items-end">
      <Button type="button" onClick={handleBatchExport} disabled={selectedCount === 0 || isSubmitting}>
        {isSubmitting ? "Wird an Zvoove übertragen…" : buttonLabel(selectedCount)}
      </Button>
      {display?.kind === "error" && (
        <p role="alert" className="text-sm text-red-600">
          {display.message}
        </p>
      )}
      {display?.kind === "results" && (
        <div className="flex flex-col items-start gap-1 text-sm sm:items-end">
          <p
            role={display.items.every((item) => item.success) ? "status" : "alert"}
            className={`font-medium ${display.items.every((item) => item.success) ? SEVERITY_STYLES.success : SEVERITY_STYLES.error}`}
          >
            {summaryMessage(display.items)}
          </p>
          <ul aria-label="Ergebnis der zvoove-Übertragung" className="flex flex-col gap-0.5 sm:text-right">
            {display.items.map((item) => (
              <li key={item.applicantId} className={SEVERITY_STYLES[item.display.severity]}>
                <span className="font-medium">{item.displayName}:</span> {item.display.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
