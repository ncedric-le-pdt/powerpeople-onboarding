import "server-only";
import type { InvitationKind } from "@/lib/belehrungen/invitation-types";

export type BelehrungInvitationEmailInput = {
  kind: InvitationKind;
  linkUrl: string;
  expiresAt: Date | null;
  firstName: string | null;
};

export type BelehrungInvitationEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECTS: Record<InvitationKind, string> = {
  initial: "Ihre Belehrungen bei PowerPeople",
  resend: "Ihre Belehrungen bei PowerPeople – neuer Link",
  reminder: "Erinnerung: Bitte erledigen Sie Ihre Belehrungen bei PowerPeople",
};

const INTRO: Record<InvitationKind, string> = {
  initial: "bitte absolvieren Sie Ihre vorgeschriebenen Belehrungen bei PowerPeople. Den Zugang finden Sie unter dem folgenden Link.",
  resend: "hier erhalten Sie einen neuen Link zu Ihren Belehrungen bei PowerPeople. Bitte nutzen Sie diesen Link.",
  reminder: "wir möchten Sie freundlich an Ihre Belehrungen bei PowerPeople erinnern. Den Zugang finden Sie unter dem folgenden Link.",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatExpiry(expiresAt: Date): string {
  return new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeZone: "Europe/Berlin" }).format(expiresAt);
}

/**
 * Pure template. Carries only the link, the expiry and an optional first
 * name — no applicant id, Personalnummer, branch or tracking.
 */
export function buildBelehrungInvitationEmail(input: BelehrungInvitationEmailInput): BelehrungInvitationEmailContent {
  const { kind, linkUrl, expiresAt, firstName } = input;
  const greeting = firstName ? `Hallo ${escapeHtml(firstName)},` : "Hallo,";
  const expiry = expiresAt ? `Dieser Link ist bis zum ${formatExpiry(expiresAt)} gültig.` : "";
  const ignore = "Falls Sie diese E-Mail nicht erwartet haben, können Sie sie ignorieren.";
  const safeUrl = escapeHtml(linkUrl);

  const html = `
<!doctype html>
<html lang="de">
  <body style="margin:0;padding:0;background-color:#f7f7f8;font-family:Arial,Helvetica,sans-serif;color:#44444f;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f7f7f8;padding:32px 16px;">
      <tr><td align="center">
        <table role="presentation" width="100%" style="max-width:480px;background-color:#ffffff;border-radius:16px;padding:32px;">
          <tr><td>
            <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">${greeting}</p>
            <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">${INTRO[kind]}</p>
            <p style="margin:0 0 24px;text-align:center;">
              <a href="${safeUrl}" style="display:inline-block;background-color:#e40046;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:8px;">Belehrungen starten</a>
            </p>
            ${expiry ? `<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#6b6b74;">${expiry}</p>` : ""}
            <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">${ignore}</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>
`.trim();

  const text = [greeting, "", INTRO[kind], "", "Belehrungen starten:", linkUrl, "", ...(expiry ? [expiry, ""] : []), ignore].join("\n");

  return { subject: SUBJECTS[kind], html, text };
}
