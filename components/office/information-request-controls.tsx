"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { InformationRequestDialog, informationRequestNotice } from "@/components/office/information-request-dialog";
import { useInformationRequestsState } from "@/components/office/information-requests-state";
import {
  resolveInformationRequestAction,
  retryInformationRequestDeliveryAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";

const ACTION_FAILED = "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.";

/** "Neue Informationsanfrage" next to the request history: always available for a submitted applicant. */
export function NewInformationRequestButton({ applicantId }: { applicantId: string }) {
  const router = useRouter();
  const { publish, reportExternalTransition } = useInformationRequestsState();
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          setNotice(null);
          setOpen(true);
        }}
      >
        Informationen anfordern
      </Button>
      {notice && (
        <p role="status" className="max-w-sm text-right text-xs text-brand-charcoal">
          {notice}
        </p>
      )}
      <InformationRequestDialog
        applicantId={applicantId}
        open={open}
        onClose={() => setOpen(false)}
        onCreated={(result) => {
          setOpen(false);
          setNotice(informationRequestNotice(result));
          publish(result.snapshot);
          if (result.workflow) reportExternalTransition(result.workflow);
          router.refresh();
        }}
      />
    </div>
  );
}

/** Sends the email of a request again (failed or unconfirmed delivery only). */
export function ResendInformationRequestButton({ applicantId, requestId }: { applicantId: string; requestId: string }) {
  const router = useRouter();
  const { publish } = useInformationRequestsState();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ kind: "error" | "info"; text: string } | null>(null);

  async function handleClick() {
    if (pending) return;
    setPending(true);
    setMessage(null);
    let result: Awaited<ReturnType<typeof retryInformationRequestDeliveryAction>>;
    try {
      result = await retryInformationRequestDeliveryAction(applicantId, requestId);
    } catch {
      result = { success: false, error: ACTION_FAILED };
    }
    setPending(false);
    if (!result.success) {
      setMessage({ kind: "error", text: result.error });
      return;
    }
    if (result.delivery !== "sent") {
      setMessage({ kind: "error", text: "Der E-Mail-Versand war erneut nicht erfolgreich bestätigt. Details stehen im Status." });
    }
    publish(result.snapshot);
    router.refresh();
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <Button type="button" variant="secondary" onClick={handleClick} disabled={pending} className="px-3 py-1.5 text-sm">
        {pending ? "Wird gesendet…" : "E-Mail erneut senden"}
      </Button>
      {message && (
        <p role={message.kind === "error" ? "alert" : "status"} className="text-xs text-red-600">
          {message.text}
        </p>
      )}
    </div>
  );
}

/**
 * Office marks an answered request as resolved after reading the answer.
 * Two-step inline confirmation; nothing resolves automatically.
 */
export function ResolveInformationRequestButton({ applicantId, requestId }: { applicantId: string; requestId: string }) {
  const router = useRouter();
  const { publish } = useInformationRequestsState();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError(null);
    let result: Awaited<ReturnType<typeof resolveInformationRequestAction>>;
    try {
      result = await resolveInformationRequestAction(applicantId, requestId);
    } catch {
      result = { success: false, error: ACTION_FAILED };
    }
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setConfirming(false);
    publish(result.snapshot);
    router.refresh();
  }

  if (!confirming) {
    return (
      <Button type="button" onClick={() => setConfirming(true)} className="px-3 py-1.5 text-sm">
        Als erledigt markieren
      </Button>
    );
  }

  return (
    <div role="group" aria-label="Anfrage als erledigt markieren" className="flex flex-col gap-2 text-sm">
      <span className="text-brand-muted">Haben Sie die Antwort geprüft? Die Anfrage wird als erledigt markiert.</span>
      <span className="flex gap-3">
        <Button type="button" onClick={confirm} disabled={pending} className="px-3 py-1.5 text-sm">
          {pending ? "Wird gespeichert…" : "Bestätigen"}
        </Button>
        <Button type="button" variant="secondary" onClick={() => setConfirming(false)} disabled={pending} className="px-3 py-1.5 text-sm">
          Abbrechen
        </Button>
      </span>
      {error && (
        <span role="alert" className="text-red-600">
          {error}
        </span>
      )}
    </div>
  );
}
