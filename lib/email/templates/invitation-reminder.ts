import "server-only";

export type InvitationReminderVariant = "start" | "continue";

export type InvitationReminderEmailInput = {
  variant: InvitationReminderVariant;
  linkUrl: string;
  /** When the link stops working. */
  expiresAt: Date;
  firstName: string | null;
};

export type InvitationReminderEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECTS: Record<InvitationReminderVariant, string> = {
  start: "Erinnerung: Bitte starten Sie Ihr PowerPeople-Onboarding",
  continue: "Erinnerung: Bitte schließen Sie Ihr PowerPeople-Onboarding ab",
};

const INTRO: Record<InvitationReminderVariant, string> = {
  start: "wir möchten Sie freundlich an Ihr Online-Onboarding bei PowerPeople erinnern. Bitte starten Sie es jetzt.",
  continue:
    "Sie haben Ihr Online-Onboarding bei PowerPeople begonnen, aber noch nicht abgeschlossen. Mit dem folgenden Link kehren Sie zu Ihren bisherigen Angaben zurück.",
};

const BUTTON: Record<InvitationReminderVariant, string> = {
  start: "Onboarding starten",
  continue: "Onboarding fortsetzen",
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
  return new Intl.DateTimeFormat("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Berlin",
  }).format(expiresAt);
}

/**
 * Pure template for the manual Einladungs-Erinnerung. Like the original
 * invitation email it carries only a link, the expiry and an optional
 * first name — no applicant id, Personalnummer or branch — and no
 * tracking of any kind.
 */
export function buildInvitationReminderEmail(input: InvitationReminderEmailInput): InvitationReminderEmailContent {
  const { variant, linkUrl, expiresAt, firstName } = input;
  const safeUrl = escapeHtml(linkUrl);
  const greeting = firstName ? `Hallo ${escapeHtml(firstName)},` : "Hallo,";
  const expiry = `Dieser Link ist bis ${formatExpiry(expiresAt)} Uhr gültig und kann nur einmal verwendet werden.`;
  const ignore = "Falls Sie diese E-Mail nicht erwartet haben, können Sie sie einfach ignorieren.";

  const html = `
<!doctype html>
<html lang="de">
  <body style="margin:0;padding:0;background-color:#f7f7f8;font-family:Arial,Helvetica,sans-serif;color:#44444f;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f7f7f8;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" style="max-width:480px;background-color:#ffffff;border-radius:16px;padding:32px;">
            <tr>
              <td>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">${greeting}</p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">${INTRO[variant]}</p>
                <p style="margin:0 0 24px;text-align:center;">
                  <a href="${safeUrl}" style="display:inline-block;background-color:#e40046;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:8px;">
                    ${BUTTON[variant]}
                  </a>
                </p>
                <p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#6b6b74;">${expiry}</p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">${ignore}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
`.trim();

  const text = [
    greeting,
    "",
    INTRO[variant],
    "",
    `${BUTTON[variant]}:`,
    linkUrl,
    "",
    expiry,
    "",
    ignore,
  ].join("\n");

  return { subject: SUBJECTS[variant], html, text };
}
