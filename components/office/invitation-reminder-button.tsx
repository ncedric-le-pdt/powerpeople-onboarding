"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  sendInvitationReminderAction,
  type SendInvitationReminderActionResult,
} from "@/app/office/(dashboard)/invitations/actions";

type InvitationReminderButtonProps = {
  inboundCandidateId: string;
  /** Receives the action's result; the table shows it on the row. */
  onResult: (result: SendInvitationReminderActionResult) => void;
};

/**
 * "Erinnern" for one invited applicant. Disabled while the Server Action
 * runs, so a double click never sends two requests; the database also
 * refuses a second reminder while one is in flight or just went out.
 */
export function InvitationReminderButton({ inboundCandidateId, onResult }: InvitationReminderButtonProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  function handleClick() {
    if (isPending) return;
    startTransition(async () => {
      onResult(await sendInvitationReminderAction(inboundCandidateId));
      router.refresh();
    });
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={isPending}
      className="text-sm font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {isPending ? "Wird gesendet …" : "Erinnern"}
    </button>
  );
}
