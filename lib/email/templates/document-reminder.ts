import "server-only";
import {
  renderButtonEmailHtml,
  renderMissingDocumentsHtml,
  renderMissingDocumentsText,
} from "@/lib/email/templates/reminder-shared";

export type DocumentReminderEmailInput = {
  resumeUrl: string;
  missingDocumentLabels: string[];
};

export type DocumentReminderEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECT = "Erinnerung zu Ihrem Bewerberbogen";

/**
 * The first automatic reminder email (one day after submission, lists every missing document). Pure template function, same
 * posture as buildApplicantRecoveryEmail: takes only a pre-built resume
 * URL and already-resolved document display labels — never an
 * applicant id, email, or any other identifying detail, so the email
 * itself reveals nothing beyond "you have a PowerPeople onboarding and
 * some documents are still missing." P1-B: sent to submitted applicants
 * too (Nachreichung), so the wording no longer assumes the form is
 * still unfinished.
 * missingDocumentLabels must be non-empty — this email is never sent
 * with nothing to ask for (the caller only sends it when there is at
 * least one missing/rejected required document).
 */
export function buildDocumentReminderEmail(
  input: DocumentReminderEmailInput,
): DocumentReminderEmailContent {
  const { resumeUrl, missingDocumentLabels } = input;

  const bodyHtml = `
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  Guten Tag,
                </p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  für Ihren PowerPeople-Bewerberbogen benötigen wir noch die folgenden Unterlagen:
                </p>
                ${renderMissingDocumentsHtml(missingDocumentLabels)}
                <p style="margin:0 0 24px;font-size:15px;line-height:1.5;">
                  Bitte laden Sie diese Dokumente über den folgenden Link hoch. Falls Sie Ihren Bewerberbogen bereits abgesendet haben, bleiben Ihre übrigen Angaben dabei unverändert.
                </p>`;

  const footerHtml = `
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Falls Sie diese Dokumente inzwischen bereits hochgeladen haben, können Sie diese E-Mail ignorieren.
                </p>`;

  const html = renderButtonEmailHtml({
    bodyHtml,
    buttonUrl: resumeUrl,
    buttonLabel: "Dokumente hochladen",
    footerHtml,
  });

  const text = [
    "Guten Tag,",
    "",
    "für Ihren PowerPeople-Bewerberbogen benötigen wir noch die folgenden Unterlagen:",
    "",
    renderMissingDocumentsText(missingDocumentLabels),
    "",
    "Bitte laden Sie diese Dokumente über den folgenden Link hoch. Falls Sie Ihren Bewerberbogen bereits abgesendet haben, bleiben Ihre übrigen Angaben dabei unverändert.",
    "",
    "Dokumente hochladen:",
    resumeUrl,
    "",
    "Falls Sie diese Dokumente inzwischen bereits hochgeladen haben, können Sie diese E-Mail ignorieren.",
  ].join("\n");

  return { subject: SUBJECT, html, text };
}

const INFECTION_PROTECTION_SUBJECT = "Letzte Erinnerung: Infektionsschutzbelehrung";

/**
 * The second and final automatic reminder: only the Infektionsschutz document
 * is still outstanding. Same privacy posture as buildDocumentReminderEmail (no
 * identifying detail beyond the resume link). `missingDocumentLabels` holds
 * the Infektionsschutz document's own label only; the caller never passes
 * other documents here.
 */
export function buildInfectionProtectionReminderEmail(
  input: DocumentReminderEmailInput,
): DocumentReminderEmailContent {
  const { resumeUrl, missingDocumentLabels } = input;

  const bodyHtml = `
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  Guten Tag,
                </p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  für Ihren PowerPeople-Bewerberbogen fehlt uns noch der Nachweis zur Infektionsschutzbelehrung. Dies ist unsere letzte Erinnerung:
                </p>
                ${renderMissingDocumentsHtml(missingDocumentLabels)}
                <p style="margin:0 0 24px;font-size:15px;line-height:1.5;">
                  Bitte laden Sie das Dokument über den folgenden Link hoch. Ihre übrigen Angaben bleiben dabei unverändert.
                </p>`;

  const footerHtml = `
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Falls Sie das Dokument inzwischen bereits hochgeladen haben, können Sie diese E-Mail ignorieren.
                </p>`;

  const html = renderButtonEmailHtml({
    bodyHtml,
    buttonUrl: resumeUrl,
    buttonLabel: "Dokument hochladen",
    footerHtml,
  });

  const text = [
    "Guten Tag,",
    "",
    "für Ihren PowerPeople-Bewerberbogen fehlt uns noch der Nachweis zur Infektionsschutzbelehrung. Dies ist unsere letzte Erinnerung:",
    "",
    renderMissingDocumentsText(missingDocumentLabels),
    "",
    "Bitte laden Sie das Dokument über den folgenden Link hoch. Ihre übrigen Angaben bleiben dabei unverändert.",
    "",
    "Dokument hochladen:",
    resumeUrl,
    "",
    "Falls Sie das Dokument inzwischen bereits hochgeladen haben, können Sie diese E-Mail ignorieren.",
  ].join("\n");

  return { subject: INFECTION_PROTECTION_SUBJECT, html, text };
}
