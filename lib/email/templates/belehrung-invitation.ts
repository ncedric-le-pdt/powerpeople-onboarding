import "server-only";
import type { InvitationKind } from "@/lib/belehrungen/invitation-types";
import { formatGreeting, renderEmail, type EmailBlock, type RenderedEmail } from "@/lib/email/layout";

export type BelehrungInvitationEmailInput = {
  kind: InvitationKind;
  linkUrl: string;
  expiresAt: Date | null;
  firstName: string | null;
};

export type BelehrungInvitationEmailContent = RenderedEmail;

const SUBJECTS: Record<InvitationKind, string> = {
  initial: "Ihre erforderlichen Belehrungen bei Power People",
  resend: "Neuer Link zu Ihren Belehrungen bei Power People",
  reminder: "Erinnerung an Ihre ausstehenden Belehrungen",
};

const PREHEADERS: Record<InvitationKind, string> = {
  initial: "Bitte absolvieren Sie Ihre vorgeschriebenen Belehrungen.",
  resend: "Hier ist Ihr neuer Zugang zu den Belehrungen.",
  reminder: "Ihre Belehrungen bei Power People sind noch offen.",
};

const INTRO: Record<InvitationKind, string> = {
  initial: "bitte absolvieren Sie Ihre vorgeschriebenen Belehrungen bei Power People. Den Zugang finden Sie unter dem folgenden Link.",
  resend: "hier erhalten Sie einen neuen Link zu Ihren Belehrungen bei Power People. Bitte nutzen Sie diesen Link.",
  reminder: "wir möchten Sie freundlich an Ihre Belehrungen bei Power People erinnern. Den Zugang finden Sie unter dem folgenden Link.",
};

const REASON: Record<InvitationKind, string> = {
  initial: "Sie erhalten diese E-Mail, weil für Ihre Tätigkeit bei Power People Belehrungen vorgeschrieben sind.",
  resend: "Sie erhalten diese E-Mail, weil Ihnen ein neuer Zugang zu Ihren Belehrungen bereitgestellt wurde.",
  reminder: "Sie erhalten diese E-Mail, weil Ihre vorgeschriebenen Belehrungen bei Power People noch offen sind.",
};

function formatExpiry(expiresAt: Date): string {
  return new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeZone: "Europe/Berlin" }).format(expiresAt);
}

/** Pure template. Carries only the link, the expiry and an optional first name. */
export function buildBelehrungInvitationEmail(input: BelehrungInvitationEmailInput): BelehrungInvitationEmailContent {
  const { kind, expiresAt } = input;
  const blocks: EmailBlock[] = [
    { type: "paragraph", text: INTRO[kind] },
    { type: "button", label: "Belehrungen starten", url: input.linkUrl },
    ...(expiresAt ? [{ type: "small", text: `Dieser Link ist bis zum ${formatExpiry(expiresAt)} gültig.` } as EmailBlock] : []),
    { type: "small", text: "Falls Sie diese E-Mail nicht erwartet haben, können Sie sie ignorieren." },
  ];
  return renderEmail({
    subject: SUBJECTS[kind],
    preheader: PREHEADERS[kind],
    greeting: formatGreeting(input.firstName),
    blocks,
    reason: REASON[kind],
  });
}
