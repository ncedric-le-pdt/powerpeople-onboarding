"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { createInformationRequestAction } from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import { INFORMATION_REQUEST_MESSAGE_MAX_LENGTH } from "@/lib/information-requests/config";
import type { OfficeCreateInformationRequestResult } from "@/lib/office/information-request-service";
import type { WithSnapshot } from "@/lib/office/information-request-snapshot";

type CreatedResult = Extract<WithSnapshot<OfficeCreateInformationRequestResult>, { success: true }>;

type InformationRequestDialogProps = {
  applicantId: string;
  open: boolean;
  onClose: () => void;
  onCreated: (result: CreatedResult) => void;
};

/**
 * "Informationen anfordern": Office writes the message the applicant will
 * read; submitting stores the request and emails the response link. One
 * request key per opening of the dialog, kept across failed submits, so a
 * double click or a retry after a lost response can never create a second
 * request or a second email. Same native <dialog> pattern as the other
 * Office dialogs.
 */
export function InformationRequestDialog({ applicantId, open, onClose, onCreated }: InformationRequestDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  // Two dialogs exist on the detail page (Prüfstatus card and request section): ids must be unique per instance.
  const idBase = useId();
  const titleId = `${idBase}-title`;
  const messageId = `${idBase}-message`;
  const requestKeyRef = useRef<string>("");
  const [message, setMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      requestKeyRef.current = crypto.randomUUID();
      setMessage("");
      setError(null);
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting) return;
    setError(null);
    setIsSubmitting(true);
    let result: WithSnapshot<OfficeCreateInformationRequestResult>;
    try {
      result = await createInformationRequestAction(applicantId, message, requestKeyRef.current);
    } catch {
      result = { success: false, error: "Die Anfrage konnte nicht gesendet werden. Bitte versuchen Sie es erneut." };
    }
    setIsSubmitting(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    onCreated(result);
  }

  const trimmed = message.trim();

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      onCancel={onClose}
      className="w-full max-w-md rounded-2xl border border-brand-border p-0 backdrop:bg-black/30"
      aria-labelledby={titleId}
    >
      {/* Rendered only while open: two instances exist on the detail page and a closed one must not expose a second labelled field. */}
      {open && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-4 p-6">
          <h2 id={titleId} className="text-lg font-semibold text-brand-charcoal">
            Informationen anfordern
          </h2>
          <p className="text-sm text-brand-muted">
            Die Bewerber:in erhält Ihre Nachricht per E-Mail mit einem persönlichen Link, über den ohne Anmeldung
            geantwortet werden kann.
          </p>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={messageId} className="text-sm font-medium text-brand-charcoal">
              Nachricht an die Bewerber:in
              <span className="text-red-600" aria-hidden="true">
                {" "}
                *
              </span>
            </label>
            <textarea
              id={messageId}
              required
              rows={6}
              maxLength={INFORMATION_REQUEST_MESSAGE_MAX_LENGTH}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              disabled={isSubmitting}
              className="rounded-lg border border-brand-border px-4 py-2.5 text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 disabled:cursor-not-allowed disabled:opacity-60"
            />
            <span className="self-end text-xs text-brand-muted">
              {message.length} / {INFORMATION_REQUEST_MESSAGE_MAX_LENGTH}
            </span>
          </div>

          {error && (
            <p role="alert" className="text-sm text-red-600">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-3">
            <Button type="button" variant="secondary" onClick={onClose} disabled={isSubmitting}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={isSubmitting || trimmed === ""}>
              {isSubmitting ? "Wird gesendet…" : "Anfrage senden"}
            </Button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** What Office is told right after sending; the details live in the request history. */
export function informationRequestNotice(result: CreatedResult): string | null {
  if (result.delivery === null) return null;
  if (result.delivery === "sent") return "Die Informationsanfrage wurde per E-Mail versendet.";
  if (result.delivery === "failed") {
    return "Die Anfrage wurde gespeichert, die E-Mail konnte aber nicht versendet werden. Sie können den Versand unter „Informationsanfragen“ wiederholen.";
  }
  return "Die Anfrage wurde gespeichert, der E-Mail-Versand konnte aber nicht bestätigt werden. Prüfen Sie den Status unter „Informationsanfragen“.";
}
