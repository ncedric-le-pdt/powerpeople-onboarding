"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  resendInvitationAction,
  type SendInvitationActionResult,
} from "@/app/office/(dashboard)/invitations/actions";

type ResendInvitationButtonProps = {
  inboundCandidateId: string;
  onResult: (result: SendInvitationActionResult) => void;
};

/**
 * "Neue Einladung senden" after the email was corrected following an
 * already-sent invitation. Disabled while running; the server allows the
 * resend only once per correction.
 */
export function ResendInvitationButton({ inboundCandidateId, onResult }: ResendInvitationButtonProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  function handleClick() {
    if (isPending) return;
    startTransition(async () => {
      onResult(await resendInvitationAction(inboundCandidateId));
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
      {isPending ? "Wird gesendet …" : "Neue Einladung senden"}
    </button>
  );
}
