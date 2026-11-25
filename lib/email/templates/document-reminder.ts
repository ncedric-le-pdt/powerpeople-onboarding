import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";
import { buildMissingDocumentItems } from "@/lib/email/missing-documents";

export type DocumentReminderEmailInput = {
  resumeUrl: string;
  missingDocumentLabels: string[];
};

export type DocumentReminderEmailContent = RenderedEmail;

const SUBJECT = "Erinnerung: Vervollständigung Ihrer Bewerbungsunterlagen";

/**
 * The first automatic reminder email (one day after submission, lists every
 * missing document). Pure template: takes only a pre-built resume URL and
 * already-resolved document display labels, never an applicant id or email,
 * so the email reveals nothing beyond "you have a Power People onboarding and
 * some documents are still missing". Sent to submitted applicants too
 * (Nachreichung). missingDocumentLabels must be non-empty.
 */
export function buildDocumentReminderEmail(input: DocumentReminderEmailInput): DocumentReminderEmailContent {
  return renderEmail({
    subject: SUBJECT,
    preheader: "Für Ihre Bewerbung fehlen noch Unterlagen. Hier können Sie sie hochladen.",
    greeting: formatGreeting(null),
    blocks: [
      { type: "paragraph", text: "für Ihre Bewerbung bei Power People benötigen wir noch die folgenden Unterlagen:" },
      { type: "list", items: buildMissingDocumentItems(input.missingDocumentLabels) },
      {
        type: "paragraph",
        text: "Bitte laden Sie diese Dokumente über den folgenden Link hoch. Falls Sie Ihren Bewerberbogen bereits abgesendet haben, bleiben Ihre übrigen Angaben dabei unverändert.",
      },
      { type: "button", label: "Dokumente hochladen", url: input.resumeUrl },
      { type: "small", text: "Falls Sie diese Dokumente inzwischen bereits hochgeladen haben, können Sie diese E-Mail ignorieren." },
    ],
    reason: "Sie erhalten diese E-Mail, weil Sie sich bei Power People beworben haben und noch Unterlagen fehlen.",
  });
}

const INFECTION_PROTECTION_SUBJECT = "Letzte Erinnerung: Ihre Infektionsschutzbelehrung bei Power People";

/**
 * The second and final automatic reminder: only the Infektionsschutz document
 * is still outstanding. Same privacy posture as buildDocumentReminderEmail.
 */
export function buildInfectionProtectionReminderEmail(input: DocumentReminderEmailInput): DocumentReminderEmailContent {
  return renderEmail({
    subject: INFECTION_PROTECTION_SUBJECT,
    preheader: "Für Ihre Bewerbung fehlt noch der Nachweis zur Infektionsschutzbelehrung.",
    greeting: formatGreeting(null),
    blocks: [
      {
        type: "paragraph",
        text: "für Ihre Bewerbung bei Power People fehlt uns noch der Nachweis zur Infektionsschutzbelehrung. Dies ist unsere letzte Erinnerung:",
      },
      { type: "list", items: buildMissingDocumentItems(input.missingDocumentLabels) },
      { type: "paragraph", text: "Bitte laden Sie das Dokument über den folgenden Link hoch. Ihre übrigen Angaben bleiben dabei unverändert." },
      { type: "button", label: "Dokument hochladen", url: input.resumeUrl },
      { type: "small", text: "Falls Sie das Dokument inzwischen bereits hochgeladen haben, können Sie diese E-Mail ignorieren." },
    ],
    reason: "Sie erhalten diese E-Mail, weil Sie sich bei Power People beworben haben und der Nachweis noch fehlt.",
  });
}
