"use client";

import {
  describeExportStage,
  describeNextAction,
  IDENTITY_UNVERIFIED_MESSAGE,
  RESPONSE_INCOMPATIBLE_MESSAGE,
} from "@/lib/office/export-result-messages";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { useApplicantExportState } from "@/components/office/applicant-export-state";
import { exportApplicantToZvooveAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { OfficeZvooveExportResult } from "@/lib/office/zvoove-export-service";

type ZvooveExportActionsProps = {
  applicantId: string;
  status: OfficeWorkflowStatus | null;
  /**
   * Called when the action's result proves the applicant is now exported
   * (exported / already_current / exported_documents_need_attention, and
   * not a finalization_uncertain warning), so the page can show the new
   * status without waiting for a refresh.
   */
  onExported?: () => void;
};

const EXPORTED_CODES = new Set<OfficeZvooveExportResult["code"]>(["exported", "already_current", "exported_documents_need_attention"]);

const NOT_AUTHORIZED_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const INVALID_REQUEST_MESSAGE = "Ungültige Bewerber-ID.";
const CONCURRENT_EXPORT_MESSAGE =
  "Ein anderer Übertragungsvorgang läuft bereits. Bitte versuchen Sie es in Kürze erneut.";
const EXPORT_UNAVAILABLE_MESSAGE =
  "Die Übertragung ist derzeit nicht möglich. Bitte wenden Sie sich an einen Administrator.";
const NOT_EXPORT_READY_MESSAGE = "Dieser Bewerber ist nicht mehr exportbereit. Bitte laden Sie die Seite neu.";
const DOCUMENTS_NEED_ATTENTION_MESSAGE =
  "Mindestens ein Dokument konnte nicht übertragen werden. Bitte prüfen Sie den Status der Dokumente im Bereich „Dokumente“. Dokumente mit „Zvoove-Übertragung unklar“ werden nicht automatisch erneut gesendet; sie lassen sich über „Mit zvoove abgleichen“ klären.";
const DATA_INVALID_MESSAGE = "Die Bewerberdaten konnten nicht übertragen werden. Bitte prüfen Sie die Angaben.";
const IDENTITY_RECONCILIATION_MESSAGE =
  "Die Zvoove-Verknüpfung konnte nicht eindeutig bestätigt werden. Bitte wenden Sie sich an einen Administrator.";
const WRITE_UNCERTAIN_MESSAGE =
  "Die Übertragung konnte nicht bestätigt werden. Bitte wenden Sie sich an einen Administrator, bevor Sie es erneut versuchen.";
const WRITE_UNCONFIRMED_MESSAGE =
  "Die Übertragung wurde möglicherweise bereits durchgeführt, konnte aber nicht bestätigt werden. Bitte lassen Sie dies prüfen, bevor Sie es erneut versuchen.";
const VERIFICATION_FAILED_MESSAGE =
  "Die Übertragung wurde durchgeführt, die Werte stimmen jedoch nicht überein. Bitte lassen Sie dies prüfen.";
const UNEXPECTED_ERROR_MESSAGE =
  "Es ist ein unerwarteter Fehler aufgetreten. Bitte versuchen Sie es erneut oder wenden Sie sich an einen Administrator.";
const EXPORTED_MESSAGE = "Der Bewerber wurde erfolgreich an Zvoove übertragen.";
const ALREADY_CURRENT_MESSAGE = "Die Daten bei Zvoove sind bereits aktuell.";
const FINALIZATION_UNCERTAIN_MESSAGE =
  "Der Vorgang wurde möglicherweise abgeschlossen, der Status konnte jedoch nicht zuverlässig bestätigt werden. Der aktuelle Status wird geladen.";

type DisplaySeverity = "success" | "info" | "warning" | "error";

export type ResultDisplay = {
  message: string;
  severity: DisplaySeverity;
  // Whether to re-fetch authoritative server state after showing this
  // message — never a claim about what that state will turn out to be
  // (see describeResult's own comment on the finalization_uncertain
  // case in particular).
  shouldRefresh: boolean;
  /**
   * A second, separate statement shown beneath the first — used when the
   * applicant transfer succeeded but some document transfers still need
   * attention, so the two facts are never merged into one message.
   */
  secondary?: { message: string; severity: DisplaySeverity };
};

/**
 * Pure, closed translation from T9.3's machine-readable
 * OfficeZvooveExportResult to exactly what this button may show. There
 * is nothing here to accidentally leak: OfficeZvooveExportResult itself
 * has no field for a raw ExportErrorCode, resource id/type, claim
 * token, attemptedFields, or exception detail — only `success`, `code`,
 * `nextAction`, and `warning`, all closed enums.
 *
 * finalization_uncertain is checked first, independent of `code`
 * (mirroring lib/office/zvoove-export-service.ts's own "warning is
 * computed independently of the primary outcome" design): a client-side
 * transport failure while finalizing does not prove the underlying
 * PostgreSQL transaction rolled back — it may have committed and only
 * the acknowledgment was lost. This message deliberately claims neither
 * outcome; refreshing is what actually resolves it, since the
 * transaction that would set the workflow to 'exported' is the exact
 * same one that recorded the finalize result (T9.4 architecture gate) —
 * whatever the refreshed page shows is the true, authoritative state.
 */
function withContext(message: string, result: OfficeZvooveExportResult): string {
  return [message, describeExportStage(result.failedStage), describeNextAction(result.nextAction)].filter(Boolean).join(" ");
}

export function describeResult(result: OfficeZvooveExportResult): ResultDisplay {
  if (result.warning === "finalization_uncertain") {
    return { message: FINALIZATION_UNCERTAIN_MESSAGE, severity: "warning", shouldRefresh: true };
  }

  switch (result.code) {
    case "exported":
      return { message: EXPORTED_MESSAGE, severity: "success", shouldRefresh: true };
    case "already_current":
      return { message: ALREADY_CURRENT_MESSAGE, severity: "success", shouldRefresh: true };
    case "not_authorized":
      return { message: NOT_AUTHORIZED_MESSAGE, severity: "error", shouldRefresh: false };
    case "invalid_request":
      return { message: INVALID_REQUEST_MESSAGE, severity: "error", shouldRefresh: false };
    case "concurrent_export":
      return { message: CONCURRENT_EXPORT_MESSAGE, severity: "info", shouldRefresh: false };
    case "export_unavailable":
      return { message: EXPORT_UNAVAILABLE_MESSAGE, severity: "error", shouldRefresh: false };
    case "not_export_ready":
      // The page's own idea of "still export_ready" is stale — refresh
      // so the badge/button reflect the applicant's real current state.
      return { message: NOT_EXPORT_READY_MESSAGE, severity: "warning", shouldRefresh: true };
    case "data_invalid":
      return { message: DATA_INVALID_MESSAGE, severity: "error", shouldRefresh: false };
    case "identity_reconciliation_required":
      return { message: IDENTITY_RECONCILIATION_MESSAGE, severity: "error", shouldRefresh: false };
    case "identity_unverified":
      return { message: withContext(IDENTITY_UNVERIFIED_MESSAGE, result), severity: "error", shouldRefresh: false };
    case "response_incompatible":
      return { message: withContext(RESPONSE_INCOMPATIBLE_MESSAGE, result), severity: "error", shouldRefresh: false };
    case "write_uncertain":
      return { message: WRITE_UNCERTAIN_MESSAGE, severity: "error", shouldRefresh: false };
    case "write_unconfirmed":
      return { message: WRITE_UNCONFIRMED_MESSAGE, severity: "warning", shouldRefresh: false };
    case "verification_failed":
      return { message: VERIFICATION_FAILED_MESSAGE, severity: "error", shouldRefresh: false };
    case "exported_documents_need_attention":
      return {
        message: EXPORTED_MESSAGE,
        severity: "success",
        shouldRefresh: true,
        secondary: { message: DOCUMENTS_NEED_ATTENTION_MESSAGE, severity: "warning" },
      };
    case "unexpected_error":
      return { message: UNEXPECTED_ERROR_MESSAGE, severity: "error", shouldRefresh: false };
  }

  // Exhaustiveness guard (matches lib/office/zvoove-export-service.ts's
  // own convention): if a future OfficeZvooveExportCode is added without
  // updating this switch, `result.code`'s narrowed type here is no
  // longer `never` and `npx tsc --noEmit` fails.
  const _exhaustive: never = result.code;
  return _exhaustive;
}

export const SEVERITY_STYLES: Record<DisplaySeverity, string> = {
  success: "text-emerald-700",
  info: "text-blue-700",
  warning: "text-orange-700",
  error: "text-red-600",
};

/**
 * The "An zvoove übertragen" button (Ticket T9.4) — offered only for a
 * workflow currently in 'export_ready'. A confirmed structured export
 * moves the applicant to 'exported' even when some document transfers did
 * not settle; the button then disappears (zvoove_export_acquire_claim
 * requires export_ready for a full export — no profile re-export path
 * exists) and later documents are transferred through the separate
 * documents-only action in the Dokumente card. The result message stays
 * visible after the button is gone.
 *
 * No confirmation dialog: this is a one-shot action, not a destructive
 * state change like WorkflowActions' transitions — matching
 * ExportActions' own posture exactly.
 *
 * Never sends anything beyond applicantId to the server —
 * officeUserId/officeBranch are resolved exclusively inside
 * exportApplicantToZvooveAction from the verified Office session.
 *
 * No automatic retry: exactly one Server Action call per click;
 * `disabled={isSubmitting}` is the only guard against a repeated click
 * while a request is already in flight.
 */
export function ZvooveExportActions({ applicantId, status, onExported }: ZvooveExportActionsProps) {
  const router = useRouter();
  const { reportExportStates } = useApplicantExportState();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [display, setDisplay] = useState<ResultDisplay | null>(null);

  // The button belongs to export_ready only, but a just-finished export's
  // message must stay visible after the status has moved on to exported.
  if (status !== "export_ready" && display === null) {
    return null;
  }

  async function handleClick() {
    setDisplay(null);
    setIsSubmitting(true);
    const result = await exportApplicantToZvooveAction(applicantId);
    setIsSubmitting(false);

    if (result.documentStates) {
      reportExportStates(result.documentStates);
    }
    if (result.warning !== "finalization_uncertain" && EXPORTED_CODES.has(result.code)) {
      onExported?.();
    }

    const next = describeResult(result);
    setDisplay(next);
    if (next.shouldRefresh) {
      router.refresh();
    }
  }

  return (
    <div className="flex flex-col items-start gap-1.5 border-t border-brand-border pt-3">
      {status === "export_ready" && (
        <Button type="button" onClick={handleClick} disabled={isSubmitting}>
          {isSubmitting ? "Wird an Zvoove übertragen…" : "An zvoove übertragen"}
        </Button>
      )}
      {display && (
        <p
          role={display.severity === "error" ? "alert" : "status"}
          className={`text-sm ${SEVERITY_STYLES[display.severity]}`}
        >
          {display.message}
        </p>
      )}
      {display?.secondary && (
        <p
          role={display.secondary.severity === "error" ? "alert" : "status"}
          className={`text-sm ${SEVERITY_STYLES[display.secondary.severity]}`}
        >
          {display.secondary.message}
        </p>
      )}
    </div>
  );
}
