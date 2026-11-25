import "server-only";
import { formatGreeting, renderEmail, type RenderedEmail } from "@/lib/email/layout";

export type InvitationReminderVariant = "start" | "continue";

export type InvitationReminderEmailInput = {
  variant: InvitationReminderVariant;
  linkUrl: string;
  /** When the link stops working. */
  expiresAt: Date;
  firstName: string | null;
};

export type InvitationReminderEmailContent = RenderedEmail;

const SUBJECTS: Record<InvitationReminderVariant, string> = {
  start: "Erinnerung: Ihre Bewerbung bei Power People starten",
  continue: "Ihre Bewerbung bei Power People fortsetzen",
};

const PREHEADERS: Record<InvitationReminderVariant, string> = {
  start: "Bitte starten Sie Ihr Online-Onboarding bei Power People.",
  continue: "Mit diesem Link kehren Sie zu Ihren bisherigen Angaben zurück.",
};

const INTRO: Record<InvitationReminderVariant, string> = {
  start: "wir möchten Sie freundlich an Ihr Online-Onboarding bei Power People erinnern. Bitte starten Sie es jetzt.",
  continue:
    "Sie haben Ihr Online-Onboarding bei Power People begonnen, aber noch nicht abgeschlossen. Mit dem folgenden Link kehren Sie zu Ihren bisherigen Angaben zurück.",
};

const BUTTON: Record<InvitationReminderVariant, string> = {
  start: "Onboarding starten",
  continue: "Onboarding fortsetzen",
};

const REASON: Record<InvitationReminderVariant, string> = {
  start: "Sie erhalten diese E-Mail, weil Power People Sie zum Online-Onboarding eingeladen hat und es noch nicht begonnen wurde.",
  continue: "Sie erhalten diese E-Mail, weil Ihr Online-Onboarding bei Power People noch nicht abgeschlossen ist.",
};

function formatExpiry(expiresAt: Date): string {
  return new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Berlin",
  }).format(expiresAt);
}

/**
 * Pure template for the manual Einladungs-Erinnerung: only a link, the
 * expiry and an optional first name.
 */
export function buildInvitationReminderEmail(input: InvitationReminderEmailInput): InvitationReminderEmailContent {
  const { variant } = input;
  return renderEmail({
    subject: SUBJECTS[variant],
    preheader: PREHEADERS[variant],
    greeting: formatGreeting(input.firstName),
    blocks: [
      { type: "paragraph", text: INTRO[variant] },
      { type: "button", label: BUTTON[variant], url: input.linkUrl },
      { type: "small", text: `Dieser Link ist bis ${formatExpiry(input.expiresAt)} Uhr gültig und kann nur einmal verwendet werden.` },
      { type: "small", text: "Falls Sie diese E-Mail nicht erwartet haben, können Sie sie einfach ignorieren." },
    ],
    reason: REASON[variant],
  });
}
