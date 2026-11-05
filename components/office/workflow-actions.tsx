"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/office/confirm-dialog";
import { InformationRequestDialog, informationRequestNotice } from "@/components/office/information-request-dialog";
import { useInformationRequestsState } from "@/components/office/information-requests-state";
import { transitionWorkflowAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type {
  OfficeTransitionedWorkflowState,
  OfficeWorkflowStatus,
  OfficeWorkflowTargetStatus,
} from "@/lib/office/applicant-workflow-service";

type WorkflowActionsProps = {
  applicantId: string;
  status: OfficeWorkflowStatus | null;
  /**
   * Called with the committed state after a successful transition, so the
   * Prüfstatus card can show it immediately (see WorkflowStatusControls).
   * Never called for a failed transition.
   */
  onTransitioned?: (workflow: OfficeTransitionedWorkflowState) => void;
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
 * valid for the current state. Mirrors the DB transition matrix exactly
 * (office_transition_applicant_workflow, Ticket UX refinement Change 5):
 * new -> missing_info_requested | export_ready;
 * missing_info_requested -> supplied;
 * supplied -> missing_info_requested | export_ready.
 * Every transition goes through a confirmation step first: a reused
 * ConfirmDialog for every transition except * -> missing_info_requested,
 * which is the "Informationen anfordern" request (InformationRequestDialog):
 * it emails the applicant and performs the transition in the same database
 * transaction. Nothing here updates the
 * card optimistically: only after a successful transition is the
 * committed state (returned by the Server Action) handed to
 * onTransitioned, and router.refresh() is still requested for the rest of
 * the page.
 */
export function WorkflowActions({ applicantId, status, onTransitioned }: WorkflowActionsProps) {
  const router = useRouter();
  const { publish } = useInformationRequestsState();

  const [armedConfirm, setArmedConfirm] = useState<ArmedConfirm | null>(null);
  const [isSubmittingConfirm, setIsSubmittingConfirm] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const [isRequestOpen, setRequestOpen] = useState(false);
  const [requestNotice, setRequestNotice] = useState<string | null>(null);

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
    onTransitioned?.(result.workflow);
    router.refresh();
  }

  function openRequest() {
    setRequestNotice(null);
    setRequestOpen(true);
  }

  function handleRequestCreated(result: Parameters<typeof informationRequestNotice>[0]) {
    setRequestOpen(false);
    setRequestNotice(informationRequestNotice(result));
    publish(result.snapshot);
    // Only a request that actually moved the Prüfstatus is reported as a transition.
    if (result.workflow) onTransitioned?.(result.workflow);
    router.refresh();
  }

  if (status === null || status === "export_ready" || status === "exported") {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-2">
      {status === "new" && (
        <>
          <Button type="button" variant="secondary" onClick={openRequest}>
            Informationen anfordern
          </Button>
          <Button
            type="button"
            onClick={() =>
              openConfirm({
                target: "export_ready",
                title: "Als exportbereit markieren",
                description:
                  "Der Prüfstatus wird auf „Exportbereit“ gesetzt. Nichts fehlt — es wurde keine Nachreichung angefordert.",
                confirmLabel: "Exportbereit markieren",
                pendingLabel: "Wird markiert…",
              })
            }
          >
            Exportbereit markieren
          </Button>
        </>
      )}

      {status === "missing_info_requested" && (
        <Button
          type="button"
          onClick={() =>
            openConfirm({
              target: "supplied",
              title: "Nachreichung erhalten bestätigen",
              description:
                "Bestätigen Sie, dass die angeforderte Nachreichung außerhalb des Systems (z. B. per E-Mail oder Telefon) eingegangen ist.",
              confirmLabel: "Nachreichung erhalten bestätigen",
              pendingLabel: "Wird bestätigt…",
            })
          }
        >
          Nachreichung erhalten bestätigen
        </Button>
      )}

      {status === "supplied" && (
        <>
          <Button type="button" variant="secondary" onClick={openRequest}>
            Erneut Informationen anfordern
          </Button>
          <Button
            type="button"
            onClick={() =>
              openConfirm({
                target: "export_ready",
                title: "Als exportbereit markieren",
                description: "Der Prüfstatus wird auf „Exportbereit“ gesetzt.",
                confirmLabel: "Exportbereit markieren",
                pendingLabel: "Wird markiert…",
              })
            }
          >
            Exportbereit markieren
          </Button>
        </>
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

      <InformationRequestDialog
        applicantId={applicantId}
        open={isRequestOpen}
        onClose={() => setRequestOpen(false)}
        onCreated={handleRequestCreated}
      />

      {requestNotice && (
        <p role="status" className="basis-full text-sm text-brand-charcoal">
          {requestNotice}
        </p>
      )}
    </div>
  );
}
