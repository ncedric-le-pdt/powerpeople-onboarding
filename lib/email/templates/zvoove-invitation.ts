import "server-only";

export type ZvooveInvitationEmailInput = {
  invitationUrl: string;
  expiresInDays: number;
  firstName: string | null;
};

export type ZvooveInvitationEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECT = "Willkommen bei PowerPeople – Onboarding starten";

/**
 * Same minimal, dependency-free HTML escaping as
 * lib/email/templates/applicant-recovery.ts — this template interpolates
 * a URL and, optionally, a first name, neither of which is ever
 * caller-supplied free-form HTML; this is defense-in-depth against a
 * malformed/adversarial value, not a general-purpose sanitizer.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Pure template function for the first, automatic Zvoove-invitation
 * email. Deliberately takes only a pre-built URL, a duration, and an
 * optional first name — never an applicant id, Personalnummer, branch,
 * or Zvoove resource id — so the email itself reveals nothing about the
 * applicant's internal/Zvoove identity beyond "someone at PowerPeople
 * invited this address to onboard." No external images, no tracking
 * pixel, no analytics link — same posture as every other applicant-
 * facing email in this codebase.
 */
export function buildZvooveInvitationEmail(
  input: ZvooveInvitationEmailInput,
): ZvooveInvitationEmailContent {
  const { invitationUrl, expiresInDays, firstName } = input;
  const safeUrl = escapeHtml(invitationUrl);
  const greeting = firstName ? `Hallo ${escapeHtml(firstName)},` : "Hallo,";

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
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  ${greeting}
                </p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  willkommen bei PowerPeople! Bitte starten Sie jetzt Ihr Online-Onboarding.
                </p>
                <p style="margin:0 0 24px;text-align:center;">
                  <a href="${safeUrl}" style="display:inline-block;background-color:#e40046;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:8px;">
                    Onboarding starten
                  </a>
                </p>
                <p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Dieser Link ist ${expiresInDays} Tage gültig und kann nur einmal verwendet werden.
                </p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Falls Sie diese E-Mail nicht erwartet haben, können Sie sie einfach ignorieren.
                </p>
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
    "willkommen bei PowerPeople! Bitte starten Sie jetzt Ihr Online-Onboarding.",
    "",
    "Onboarding starten:",
    invitationUrl,
    "",
    `Dieser Link ist ${expiresInDays} Tage gültig und kann nur einmal verwendet werden.`,
    "",
    "Falls Sie diese E-Mail nicht erwartet haben, können Sie sie einfach ignorieren.",
  ].join("\n");

  return { subject: SUBJECT, html, text };
}
