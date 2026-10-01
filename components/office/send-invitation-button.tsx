"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  sendInvitationAction,
  type SendInvitationActionResult,
} from "@/app/office/(dashboard)/invitations/actions";

type SendInvitationButtonProps = {
  applicantId: string;
  /** Receives the action's result; the table shows it on the row. */
  onResult: (result: SendInvitationActionResult) => void;
};

/**
 * "Einladung senden" for one imported applicant whose invitation is
 * pending or failed. Disabled while the Server Action runs, so a double
 * click never sends two requests; the invitation service itself also
 * refuses a second send (claim fencing, retry backoff, "sent" is final).
 * The result is shown from the action's return value, not from the
 * follow-up refresh.
 */
export function SendInvitationButton({ applicantId, onResult }: SendInvitationButtonProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  function handleClick() {
    if (isPending) return;
    startTransition(async () => {
      onResult(await sendInvitationAction(applicantId));
      router.refresh();
    });
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={isPending}
      className="mt-2 text-sm font-medium text-brand-pink outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {isPending ? "Wird gesendet …" : "Einladung senden"}
    </button>
  );
}
