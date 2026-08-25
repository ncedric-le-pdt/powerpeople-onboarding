import "server-only";
import {
  renderButtonEmailHtml,
  renderMissingDocumentsHtml,
  renderMissingDocumentsText,
} from "@/lib/email/templates/reminder-shared";

export type OfficeMissingDocumentsRequestEmailInput = {
  resumeUrl: string;
  missingDocumentLabels: string[];
};

export type OfficeMissingDocumentsRequestEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECT = "Nachreichung fehlender Unterlagen";

/**
 * The Office-triggered "Nachreichung anfordern" email. Same pure-
 * template posture as buildDocumentReminderEmail — takes only an
 * already-built resume URL and already-resolved document labels, never
 * applicant/office identifying detail. The wording is deliberately
 * distinct from the automatic reminder (explains the office reviewed
 * the application specifically), even though the layout is identical —
 * per the ticket's own reasoning for the button label ("Nachreichung
 * anfordern", not "Anfordern"): this must read as a specific,
 * office-reviewed request, not a generic system nudge.
 */
export function buildOfficeMissingDocumentsRequestEmail(
  input: OfficeMissingDocumentsRequestEmailInput,
): OfficeMissingDocumentsRequestEmailContent {
  const { resumeUrl, missingDocumentLabels } = input;

  const bodyHtml = `
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  Guten Tag,
                </p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  wir haben Ihre Bewerbungsunterlagen geprüft. Damit wir Ihre Bewerbung weiter bearbeiten können, benötigen wir noch die folgenden Unterlagen:
                </p>
                ${renderMissingDocumentsHtml(missingDocumentLabels)}
                <p style="margin:0 0 24px;font-size:15px;line-height:1.5;">
                  Bitte reichen Sie diese Dokumente über den folgenden Link nach.
                </p>`;

  const footerHtml = `
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Bei Fragen wenden Sie sich gerne an unser Team.
                </p>`;

  const html = renderButtonEmailHtml({
    bodyHtml,
    buttonUrl: resumeUrl,
    buttonLabel: "Unterlagen nachreichen",
    footerHtml,
  });

  const text = [
    "Guten Tag,",
    "",
    "wir haben Ihre Bewerbungsunterlagen geprüft. Damit wir Ihre Bewerbung weiter bearbeiten können, benötigen wir noch die folgenden Unterlagen:",
    "",
    renderMissingDocumentsText(missingDocumentLabels),
    "",
    "Bitte reichen Sie diese Dokumente über den folgenden Link nach.",
    "",
    "Unterlagen nachreichen:",
    resumeUrl,
    "",
    "Bei Fragen wenden Sie sich gerne an unser Team.",
  ].join("\n");

  return { subject: SUBJECT, html, text };
}
