import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";

export type ZvooveInvitationEmailInput = {
  invitationUrl: string;
  expiresInDays: number;
  firstName: string | null;
};

export type ZvooveInvitationEmailContent = RenderedEmail;

const SUBJECT = "Ihre Bewerbung bei Power People – nächste Schritte";

/**
 * The first, automatic invitation email. Takes only a pre-built URL, a
 * duration and an optional first name, never an applicant id,
 * Personalnummer, branch or Zvoove resource id.
 */
export function buildZvooveInvitationEmail(input: ZvooveInvitationEmailInput): ZvooveInvitationEmailContent {
  return renderEmail({
    subject: SUBJECT,
    preheader: "Starten Sie jetzt Ihr Online-Onboarding bei Power People.",
    greeting: formatGreeting(input.firstName),
    blocks: [
      { type: "paragraph", text: "willkommen bei Power People! Bitte starten Sie jetzt Ihr Online-Onboarding." },
      { type: "button", label: "Onboarding starten", url: input.invitationUrl },
      { type: "small", text: `Dieser Link ist ${input.expiresInDays} Tage gültig und kann nur einmal verwendet werden.` },
      { type: "small", text: "Falls Sie diese E-Mail nicht erwartet haben, können Sie sie einfach ignorieren." },
    ],
    reason: "Sie erhalten diese E-Mail, weil Power People Sie zum Online-Onboarding Ihrer Bewerbung eingeladen hat.",
  });
}
