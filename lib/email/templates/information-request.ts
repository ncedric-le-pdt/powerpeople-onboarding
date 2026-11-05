import "server-only";
import { escapeHtml, renderButtonEmailHtml } from "@/lib/email/templates/reminder-shared";

export type InformationRequestEmailInput = {
  /** The Office message, shown to the applicant as written. */
  message: string;
  responseUrl: string;
  expiresAt: Date;
};

export type InformationRequestEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECT = "Rückfrage zu Ihrer Bewerbung";

const EXPIRY_FORMAT = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "Europe/Berlin",
});

/**
 * The Office-triggered "Informationen anfordern" email. Pure template: the
 * already-built response URL, the Office message and the link expiry only,
 * never applicant identifying detail. The message is escaped, and its line
 * breaks are kept.
 */
export function buildInformationRequestEmail(input: InformationRequestEmailInput): InformationRequestEmailContent {
  const expiry = EXPIRY_FORMAT.format(input.expiresAt);
  const messageHtml = escapeHtml(input.message).replace(/\r?\n/g, "<br>");

  const bodyHtml = `
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  Guten Tag,
                </p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  zu Ihrer Bewerbung haben wir eine Rückfrage:
                </p>
                <blockquote style="margin:0 0 24px;padding:12px 16px;border-left:4px solid #e40046;background-color:#f7f7f8;font-size:15px;line-height:1.5;">
                  ${messageHtml}
                </blockquote>
                <p style="margin:0 0 24px;font-size:15px;line-height:1.5;">
                  Bitte antworten Sie über den folgenden Link. Eine Anmeldung ist nicht erforderlich.
                </p>`;

  const footerHtml = `
                <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Der Link ist bis zum ${escapeHtml(expiry)} gültig und kann nur für eine Antwort verwendet werden.
                </p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Bei Fragen wenden Sie sich gerne an unser Team.
                </p>`;

  const html = renderButtonEmailHtml({
    bodyHtml,
    buttonUrl: input.responseUrl,
    buttonLabel: "Antwort abgeben",
    footerHtml,
  });

  const text = [
    "Guten Tag,",
    "",
    "zu Ihrer Bewerbung haben wir eine Rückfrage:",
    "",
    input.message,
    "",
    "Bitte antworten Sie über den folgenden Link. Eine Anmeldung ist nicht erforderlich.",
    "",
    "Antwort abgeben:",
    input.responseUrl,
    "",
    `Der Link ist bis zum ${expiry} gültig und kann nur für eine Antwort verwendet werden.`,
    "Bei Fragen wenden Sie sich gerne an unser Team.",
  ].join("\n");

  return { subject: SUBJECT, html, text };
}
