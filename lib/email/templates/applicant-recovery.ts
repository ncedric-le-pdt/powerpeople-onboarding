import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";

export type ApplicantRecoveryEmailInput = {
  recoveryUrl: string;
  expiresInMinutes: number;
};

export type ApplicantRecoveryEmailContent = RenderedEmail;

const SUBJECT = "Neuer Zugangslink zu Ihrer Bewerbung bei Power People";

/**
 * The applicant recovery magic-link email. Takes only a pre-built URL and a
 * duration, never an applicant id, email, status or step, so the email
 * reveals nothing about the applicant's account state beyond "someone
 * requested a link".
 */
export function buildApplicantRecoveryEmail(input: ApplicantRecoveryEmailInput): ApplicantRecoveryEmailContent {
  return renderEmail({
    subject: SUBJECT,
    preheader: "Mit diesem Link setzen Sie Ihre Bewerbung fort.",
    greeting: formatGreeting(null),
    blocks: [
      { type: "paragraph", text: "Sie haben einen Link angefordert, um Ihre Bewerbung bei Power People fortzusetzen." },
      { type: "button", label: "Bewerbung fortsetzen", url: input.recoveryUrl },
      { type: "small", text: `Dieser Link ist ${input.expiresInMinutes} Minuten gültig und kann nur einmal verwendet werden.` },
      { type: "small", text: "Falls Sie diesen Link nicht angefordert haben, können Sie diese E-Mail ignorieren." },
    ],
    reason: "Sie erhalten diese E-Mail, weil für diese Adresse ein Zugangslink zur Bewerbung angefordert wurde.",
  });
}
