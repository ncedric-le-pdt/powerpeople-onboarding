"use client";

import {
  describeDocumentIssues,
  describeExportStage,
  describeNextAction,
  IDENTITY_UNVERIFIED_MESSAGE,
  RESPONSE_INCOMPATIBLE_MESSAGE,
} from "@/lib/office/export-result-messages";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { exportApplicantDocumentsToZvooveAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import { useApplicantExportState } from "@/components/office/applicant-export-state";
import { describePairHolds, isDocumentTransferable, type DocumentExportState, type DocumentExportStates } from "@/lib/office/document-export-state";
import type { OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import type { OfficeWorkflowStatus } from "@/lib/office/applicant-workflow-service";
import type { OfficeZvooveDocumentExportResult } from "@/lib/office/zvoove-export-service";

type DocumentExportControlsProps = {
  applicantId: string;
  documents: OfficeApplicantDocumentItem[];
  exportStates: DocumentExportStates | null;
  workflowStatus: OfficeWorkflowStatus | null;
  /**
   * Server-computed: the Einreichungsnachweis is finalized, not yet transferred, and its Zvoove
   * export is enabled for this applicant's target. Always false while the PE mapping is unverified.
   */
  receiptTransferable?: boolean;
};

type DisplaySeverity = "success" | "info" | "warning" | "error";
type ResultDisplay = { message: string; severity: DisplaySeverity; details?: string[] };

const SEVERITY_STYLES: Record<DisplaySeverity, string> = {
  success: "text-emerald-700",
  info: "text-blue-700",
  warning: "text-orange-700",
  error: "text-red-600",
};

/**
 * Pure, closed translation of the documents-only result to what the
 * control may show. Which documents changed state is shown per row (the
 * Zvoove column), not repeated here.
 */
function withContext(message: string, result: OfficeZvooveDocumentExportResult): string {
  return [message, describeExportStage(result.failedStage), describeNextAction(result.nextAction)].filter(Boolean).join(" ");
}

function describeResult(result: OfficeZvooveDocumentExportResult): ResultDisplay {
  if (result.warning === "finalization_uncertain") {
    return {
      message:
        "Der Vorgang wurde möglicherweise abgeschlossen, der Verlauf konnte jedoch nicht zuverlässig bestätigt werden. Bitte prüfen Sie den Status der einzelnen Dokumente.",
      severity: "warning",
    };
  }

  switch (result.code) {
    case "documents_exported":
      return { message: "Die Dokumente wurden an zvoove übertragen.", severity: "success" };
    case "no_documents_to_export":
      return { message: "Es gibt keine neuen Dokumente zur Übertragung.", severity: "info" };
    case "documents_need_attention":
      return {
        details: describeDocumentIssues(result.issues),
        message:
          "Nicht alle Dokumente konnten übertragen werden. Bitte prüfen Sie den Status der einzelnen Dokumente. Dokumente mit „Zvoove-Übertragung unklar“ werden nicht automatisch erneut gesendet; sie lassen sich über „Mit zvoove abgleichen“ klären.",
        severity: "error",
      };
    case "not_authorized":
      return { message: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.", severity: "error" };
    case "invalid_request":
      return { message: "Ungültige Bewerber-ID.", severity: "error" };
    case "concurrent_export":
      return {
        message: "Ein anderer Übertragungsvorgang läuft bereits. Bitte versuchen Sie es in Kürze erneut.",
        severity: "info",
      };
    case "export_unavailable":
      return {
        message: "Die Übertragung ist derzeit nicht möglich. Bitte wenden Sie sich an einen Administrator.",
        severity: "error",
      };
    case "not_exported":
      return {
        message: "Dieser Bewerber wurde noch nicht an zvoove übertragen. Bitte laden Sie die Seite neu.",
        severity: "warning",
      };
    case "identity_reconciliation_required":
      return {
        message: "Die Zvoove-Verknüpfung konnte nicht eindeutig bestätigt werden. Bitte wenden Sie sich an einen Administrator.",
        severity: "error",
      };
    case "identity_unverified":
      return { message: withContext(IDENTITY_UNVERIFIED_MESSAGE, result), severity: "error" };
    case "response_incompatible":
      return { message: withContext(RESPONSE_INCOMPATIBLE_MESSAGE, result), severity: "error" };
    case "unexpected_error":
      return {
        message: "Es ist ein unerwarteter Fehler aufgetreten. Bitte versuchen Sie es erneut oder wenden Sie sich an einen Administrator.",
        severity: "error",
      };
  }

  // Exhaustiveness guard: a new OfficeZvooveDocumentExportCode without a
  // case here fails `npx tsc --noEmit`.
  const _exhaustive: never = result.code;
  return _exhaustive;
}

/**
 * The single "Neue Dokumente an zvoove übertragen" action of the
 * Dokumente card — shown only for an already exported applicant with at
 * least one verified document that is not yet transferred (never
 * transferred, or cleanly failed before). No per-document buttons.
 *
 * Everything shown comes from the action's returned result: each
 * document's new state goes to the shared applicant export state (so the
 * Zvoove column updates and the button disappears once nothing is left to
 * send) — there is no dependence on router.refresh() for the primary
 * result. The message stays visible after the button is gone.
 *
 * Only applicantId is sent; branch and Office user come from the
 * verified session inside the Server Action. No automatic retry, and
 * `disabled` guards a repeated click while a request is in flight (the
 * server-side claim and per-document idempotency are the real guards).
 */
export function DocumentExportControls({
  applicantId,
  documents,
  exportStates,
  workflowStatus,
  receiptTransferable = false,
}: DocumentExportControlsProps) {
  const { reviewedStatus, exportStates: exportedOverride, applicantExported, reportExportStates } = useApplicantExportState();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [display, setDisplay] = useState<ResultDisplay | null>(null);
  // Set once an export run finished successfully: the receipt (sent in the same run) no longer counts.
  const [receiptSettled, setReceiptSettled] = useState(false);

  const isExported = workflowStatus === "exported" || applicantExported;

  // A verified Vorseite/Rückseite waits for its other side: the pair is sent
  // as one PDF, never one side alone.
  const pairHolds = describePairHolds(
    documents.map((document) => ({
      requirementId: document.requirementId,
      documentType: document.documentType,
      documentId: document.documentId,
      status: document.documentId ? (reviewedStatus[document.documentId] ?? document.status) : document.status,
      side: document.side,
    })),
    exportStates
      ? Object.fromEntries(
          documents.flatMap((document) =>
            document.documentId
              ? [[document.documentId, exportedOverride[document.documentId] ?? exportStates.states[document.documentId] ?? "not_exported"]]
              : [],
          ),
        )
      : null,
  );
  const heldDocumentIds = new Set(pairHolds.flatMap((hold) => hold.heldDocumentIds));

  const transferableCount =
    exportStates === null
      ? 0
      : documents.filter((document) => {
          if (!document.documentId) return false;
          const exportState: DocumentExportState =
            exportedOverride[document.documentId] ?? exportStates.states[document.documentId] ?? "not_exported";
          return isDocumentTransferable({
            documentType: document.documentType,
            reviewStatus: reviewedStatus[document.documentId] ?? document.status,
            exportState,
            resourceType: exportStates.resourceType,
            heldForPair: heldDocumentIds.has(document.documentId),
          });
        }).length;

  const holdNotice =
    pairHolds.length > 0 ? (
      <ul data-testid="pair-hold-notice" className="mb-4 flex flex-col gap-1 text-sm text-orange-700">
        {pairHolds.map((hold) => (
          <li key={hold.documentTypeLabel}>
            {hold.kind === "partially_exported"
              ? `${hold.documentTypeLabel}: ${hold.reasons.join(", ")}. Es wird nicht automatisch als PDF erneut übertragen, damit keine doppelten Dateien entstehen – bitte in zvoove prüfen.`
              : `${hold.documentTypeLabel} wird erst als ein PDF an zvoove übertragen, wenn Vorseite und Rückseite geprüft sind: ${hold.reasons.join(", ")}.`}
          </li>
        ))}
      </ul>
    ) : null;

  const receiptPending = receiptTransferable && !receiptSettled;
  const pendingCount = transferableCount + (receiptPending ? 1 : 0);

  if (!isExported || (pendingCount === 0 && display === null)) {
    return holdNotice;
  }

  async function handleClick() {
    setDisplay(null);
    setIsSubmitting(true);
    let result: OfficeZvooveDocumentExportResult;
    try {
      result = await exportApplicantDocumentsToZvooveAction(applicantId);
    } catch {
      setIsSubmitting(false);
      // The action itself failed to answer (connection or server error): the result is
      // unknown, so Office is sent to the per-document status instead of being told to retry blindly.
      setDisplay({
        message:
          "Die Antwort des Servers konnte nicht empfangen werden. Ob Dokumente übertragen wurden, ist unklar. Bitte laden Sie die Seite neu und prüfen Sie den Status der einzelnen Dokumente, bevor Sie es erneut versuchen.",
        severity: "error",
      });
      return;
    }
    setIsSubmitting(false);

    if (result.documentStates) {
      reportExportStates(result.documentStates);
    }
    if (result.success) {
      setReceiptSettled(true);
    }
    setDisplay(describeResult(result));
  }

  return (
    <div className="mb-4 flex flex-col items-start gap-1.5">
      {holdNotice}
      {pendingCount > 0 && (
        <Button type="button" onClick={handleClick} disabled={isSubmitting}>
          {isSubmitting ? "Wird an zvoove übertragen…" : "Neue Dokumente an zvoove übertragen"}
        </Button>
      )}
      {display && (
        <div role={display.severity === "error" ? "alert" : "status"} className={`text-sm ${SEVERITY_STYLES[display.severity]}`}>
          <p>{display.message}</p>
          {display.details && display.details.length > 0 && (
            <ul data-testid="export-issue-details" className="mt-1 list-disc pl-5">
              {display.details.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
