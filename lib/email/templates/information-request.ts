import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";

export type InformationRequestEmailInput = {
  /** The Office message, shown to the applicant as written. */
  message: string;
  responseUrl: string;
  expiresAt: Date;
};

export type InformationRequestEmailContent = RenderedEmail;

const SUBJECT = "Rückfrage zu Ihrer Bewerbung bei Power People";

const EXPIRY_FORMAT = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "Europe/Berlin",
});

/**
 * The Office-triggered "Informationen anfordern" email. Pure template: the
 * already-built response URL, the Office message and the link expiry only.
 */
export function buildInformationRequestEmail(input: InformationRequestEmailInput): InformationRequestEmailContent {
  const expiry = EXPIRY_FORMAT.format(input.expiresAt);
  return renderEmail({
    subject: SUBJECT,
    preheader: "Unser Team hat eine Rückfrage zu Ihrer Bewerbung.",
    greeting: formatGreeting(null),
    blocks: [
      { type: "paragraph", text: "zu Ihrer Bewerbung haben wir eine Rückfrage:" },
      { type: "quote", text: input.message },
      { type: "paragraph", text: "Bitte antworten Sie über den folgenden Link. Eine Anmeldung ist nicht erforderlich." },
      { type: "button", label: "Antwort abgeben", url: input.responseUrl },
      { type: "small", text: `Der Link ist bis zum ${expiry} gültig und kann nur für eine Antwort verwendet werden.` },
    ],
    reason: "Sie erhalten diese E-Mail, weil unser Team eine Rückfrage zu Ihrer Bewerbung bei Power People hat.",
  });
}
