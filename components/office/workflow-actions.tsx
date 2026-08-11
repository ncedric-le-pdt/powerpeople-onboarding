"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/office/confirm-dialog";
import { ClarificationDialog } from "@/components/office/clarification-dialog";
import { transitionWorkflowAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeWorkflowStatus, OfficeWorkflowTargetStatus } from "@/lib/office/applicant-workflow-service";

type WorkflowActionsProps = {
  applicantId: string;
  status: OfficeWorkflowStatus | null;
};

type ArmedConfirm = {
  target: OfficeWorkflowTargetStatus;
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel: string;
};

/**
 * The one client island on the Workflow/Prüfstatus card — every button
 * valid for the current state, per Ticket 5.13.4 §15. Every transition
 * goes through a confirmation step first (§16): a reused ConfirmDialog
 * for every transition except in_review -> clarification_required, which
 * needs a reason (ClarificationDialog). Nothing here optimistically
 * updates the badge/card itself — success always calls router.refresh()
 * to re-fetch authoritative server state, exactly like
 * components/office/document-actions.tsx.
 */
export function WorkflowActions({ applicantId, status }: WorkflowActionsProps) {
  const router = useRouter();

  const [armedConfirm, setArmedConfirm] = useState<ArmedConfirm | null>(null);
  const [isSubmittingConfirm, setIsSubmittingConfirm] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [isClarificationOpen, setClarificationOpen] = useState(false);
  const [clarificationReason, setClarificationReason] = useState("");
  const [isSubmittingClarification, setIsSubmittingClarification] = useState(false);
  const [clarificationError, setClarificationError] = useState<string | null>(null);

  function openConfirm(config: ArmedConfirm) {
    setConfirmError(null);
    setArmedConfirm(config);
  }

  function closeConfirm() {
    setArmedConfirm(null);
  }

  async function handleConfirm() {
    if (!armedConfirm) return;
    setConfirmError(null);
    setIsSubmittingConfirm(true);
    const result = await transitionWorkflowAction(applicantId, armedConfirm.target);
    setIsSubmittingConfirm(false);
    if (!result.success) {
      setConfirmError(result.error);
      return;
    }
    setArmedConfirm(null);
    router.refresh();
  }

  function openClarification() {
    setClarificationReason("");
    setClarificationError(null);
    setClarificationOpen(true);
  }

  function closeClarification() {
    setClarificationOpen(false);
  }

  async function handleClarificationSubmit() {
    setClarificationError(null);
    setIsSubmittingClarification(true);
    const result = await transitionWorkflowAction(applicantId, "clarification_required", clarificationReason);
    setIsSubmittingClarification(false);
    if (!result.success) {
      setClarificationError(result.error);
      return;
    }
    setClarificationOpen(false);
    router.refresh();
  }

  if (status === null || status === "export_ready") {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-2">
      {status === "submitted" && (
        <Button
          type="button"
          onClick={() =>
            openConfirm({
              target: "in_review",
              title: "Prüfung starten",
              description: "Der Prüfstatus wird auf „In Prüfung“ gesetzt.",
              confirmLabel: "Prüfung starten",
              pendingLabel: "Wird gestartet…",
            })
          }
        >
          Prüfung starten
        </Button>
      )}

      {status === "in_review" && (
        <>
          <Button type="button" variant="secondary" onClick={openClarification}>
            Rückfrage erforderlich
          </Button>
          <Button
            type="button"
            onClick={() =>
              openConfirm({
                target: "approved",
                title: "Bewerber:in freigeben",
                description:
                  "Der Prüfstatus wird auf „Freigegeben“ gesetzt. Dies ändert nichts an offenen Dokumentprüfungen.",
                confirmLabel: "Freigeben",
                pendingLabel: "Wird freigegeben…",
              })
            }
          >
            Freigeben
          </Button>
        </>
      )}

      {status === "clarification_required" && (
        <Button
          type="button"
          onClick={() =>
            openConfirm({
              target: "applicant_corrected",
              title: "Korrektur erhalten bestätigen",
              description:
                "Bestätigen Sie, dass die angeforderte Korrektur außerhalb des Systems (z. B. per E-Mail oder Telefon) eingegangen ist.",
              confirmLabel: "Korrektur erhalten bestätigen",
              pendingLabel: "Wird bestätigt…",
            })
          }
        >
          Korrektur erhalten bestätigen
        </Button>
      )}

      {status === "applicant_corrected" && (
        <Button
          type="button"
          onClick={() =>
            openConfirm({
              target: "in_review",
              title: "Erneut prüfen",
              description: "Der Prüfstatus wird erneut auf „In Prüfung“ gesetzt.",
              confirmLabel: "Erneut prüfen",
              pendingLabel: "Wird gestartet…",
            })
          }
        >
          Erneut prüfen
        </Button>
      )}

      {status === "approved" && (
        <Button
          type="button"
          onClick={() =>
            openConfirm({
              target: "export_ready",
              title: "Als exportbereit markieren",
              description:
                "Der Prüfstatus wird auf „Exportbereit“ gesetzt. Es wird noch kein Export erzeugt (folgt in einem späteren Ticket).",
              confirmLabel: "Exportbereit markieren",
              pendingLabel: "Wird markiert…",
            })
          }
        >
          Exportbereit markieren
        </Button>
      )}

      <ConfirmDialog
        open={armedConfirm !== null}
        title={armedConfirm?.title ?? ""}
        description={armedConfirm?.description ?? ""}
        confirmLabel={armedConfirm?.confirmLabel ?? ""}
        pendingLabel={armedConfirm?.pendingLabel ?? ""}
        onCancel={closeConfirm}
        onConfirm={handleConfirm}
        isSubmitting={isSubmittingConfirm}
        error={confirmError}
      />

      <ClarificationDialog
        open={isClarificationOpen}
        reason={clarificationReason}
        onReasonChange={setClarificationReason}
        onCancel={closeClarification}
        onSubmit={handleClarificationSubmit}
        isSubmitting={isSubmittingClarification}
        error={clarificationError}
      />
    </div>
  );
}
