import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";

export type DocumentRejectionEmailInput = {
  resumeUrl: string;
  /** Applicant-facing display label of the rejected document (never the raw document type). */
  documentLabel: string;
  /** The Office rejection reason, exactly as stored. Rendered escaped; never interpreted as markup. */
  rejectionReason: string;
};

export type DocumentRejectionEmailContent = RenderedEmail;

// The document label stays out of the subject: subjects are visible in
// notifications and lock screens.
const SUBJECT = "Bitte ersetzen Sie ein Dokument Ihrer Bewerbung bei Power People";

/**
 * The email sent when Office rejects an applicant's document. Takes only an
 * already-built secure URL, an already-resolved label and the stored
 * reason. The reason is free text typed by Office; the layout escapes it
 * and keeps line breaks, the plain-text part carries it verbatim.
 */
export function buildDocumentRejectionEmail(input: DocumentRejectionEmailInput): DocumentRejectionEmailContent {
  return renderEmail({
    subject: SUBJECT,
    preheader: "Eines Ihrer Dokumente konnte nicht akzeptiert werden.",
    greeting: formatGreeting(null),
    blocks: [
      {
        type: "paragraph",
        text: `wir haben Ihr Dokument „${input.documentLabel}“ geprüft und können es leider nicht akzeptieren.`,
      },
      { type: "quote", label: "Begründung:", text: input.rejectionReason },
      { type: "paragraph", text: "Bitte laden Sie ein korrigiertes Dokument über den folgenden Link hoch. Nur dieses Dokument muss ersetzt werden." },
      { type: "button", label: "Dokument ersetzen", url: input.resumeUrl },
    ],
    reason: "Sie erhalten diese E-Mail, weil unser Team ein von Ihnen hochgeladenes Dokument geprüft hat.",
  });
}
