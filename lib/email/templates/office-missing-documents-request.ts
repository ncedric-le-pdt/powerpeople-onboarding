import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";
import { buildMissingDocumentItems } from "@/lib/email/missing-documents";

export type OfficeMissingDocumentsRequestEmailInput = {
  resumeUrl: string;
  missingDocumentLabels: string[];
};

export type OfficeMissingDocumentsRequestEmailContent = RenderedEmail;

const SUBJECT = "Ihre fehlenden Unterlagen bei Power People";

/**
 * The Office-triggered "Nachreichung anfordern" email. Wording is
 * deliberately distinct from the automatic reminder: it says the office
 * reviewed the application. Takes only an already-built resume URL and
 * resolved document labels.
 */
export function buildOfficeMissingDocumentsRequestEmail(
  input: OfficeMissingDocumentsRequestEmailInput,
): OfficeMissingDocumentsRequestEmailContent {
  return renderEmail({
    subject: SUBJECT,
    preheader: "Wir haben Ihre Unterlagen geprüft. Es fehlen noch Dokumente.",
    greeting: formatGreeting(null),
    blocks: [
      {
        type: "paragraph",
        text: "wir haben Ihre Bewerbungsunterlagen geprüft. Damit wir Ihre Bewerbung weiter bearbeiten können, benötigen wir noch die folgenden Unterlagen:",
      },
      { type: "list", items: buildMissingDocumentItems(input.missingDocumentLabels) },
      { type: "paragraph", text: "Bitte reichen Sie diese Dokumente über den folgenden Link nach." },
      { type: "button", label: "Unterlagen nachreichen", url: input.resumeUrl },
    ],
    reason: "Sie erhalten diese E-Mail, weil unser Team Ihre Bewerbungsunterlagen geprüft hat und noch Dokumente fehlen.",
  });
}
