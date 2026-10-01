import "server-only";
import { escapeHtml, renderButtonEmailHtml } from "@/lib/email/templates/reminder-shared";

export type DocumentRejectionEmailInput = {
  resumeUrl: string;
  /** Applicant-facing display label of the rejected document (never the raw document type). */
  documentLabel: string;
  /** The Office rejection reason, exactly as stored. Rendered escaped; never interpreted as markup. */
  rejectionReason: string;
};

export type DocumentRejectionEmailContent = {
  subject: string;
  html: string;
  text: string;
};

/**
 * The email sent when Office rejects an applicant's document. Same
 * pure-template posture as buildOfficeMissingDocumentsRequestEmail:
 * takes only an already-built secure URL, an already-resolved label and
 * the stored reason — never applicant/office identifying detail, ids,
 * workflow or Zvoove terminology.
 *
 * The rejection reason is free text typed by Office, so it is HTML-
 * escaped for the HTML part and line breaks are kept with pre-wrap;
 * the plain-text part carries it verbatim.
 */
export function buildDocumentRejectionEmail(input: DocumentRejectionEmailInput): DocumentRejectionEmailContent {
  const { resumeUrl, documentLabel, rejectionReason } = input;

  const subject = `Bitte Dokument ersetzen: ${documentLabel}`;

  const bodyHtml = `
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  Guten Tag,
                </p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  wir haben Ihr Dokument <strong>${escapeHtml(documentLabel)}</strong> geprüft und können es leider nicht akzeptieren.
                </p>
                <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Begründung:
                </p>
                <p style="margin:0 0 16px;padding:12px 16px;background-color:#f7f7f8;border-radius:8px;font-size:15px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(rejectionReason)}</p>
                <p style="margin:0 0 24px;font-size:15px;line-height:1.5;">
                  Bitte laden Sie ein korrigiertes Dokument über den folgenden Link hoch. Nur dieses Dokument muss ersetzt werden.
                </p>`;

  const footerHtml = `
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Bei Fragen wenden Sie sich gerne an unser Team.
                </p>`;

  const html = renderButtonEmailHtml({
    bodyHtml,
    buttonUrl: resumeUrl,
    buttonLabel: "Dokument ersetzen",
    footerHtml,
  });

  const text = [
    "Guten Tag,",
    "",
    `wir haben Ihr Dokument "${documentLabel}" geprüft und können es leider nicht akzeptieren.`,
    "",
    "Begründung:",
    rejectionReason,
    "",
    "Bitte laden Sie ein korrigiertes Dokument über den folgenden Link hoch. Nur dieses Dokument muss ersetzt werden.",
    "",
    "Dokument ersetzen:",
    resumeUrl,
    "",
    "Bei Fragen wenden Sie sich gerne an unser Team.",
  ].join("\n");

  return { subject, html, text };
}
