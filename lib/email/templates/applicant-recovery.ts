import "server-only";

export type ApplicantRecoveryEmailInput = {
  recoveryUrl: string;
  expiresInMinutes: number;
};

export type ApplicantRecoveryEmailContent = {
  subject: string;
  html: string;
  text: string;
};

const SUBJECT = "PowerPeople-Onboarding fortsetzen";

/**
 * Minimal, dependency-free HTML escaping for the one dynamic value this
 * template ever interpolates (the recovery URL). The function's input
 * type only ever accepts a URL string and a number — no caller-supplied
 * HTML is ever accepted — so this is defense-in-depth against a
 * malformed/adversarial URL value, not a general-purpose sanitizer.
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
 * Pure template function for the applicant recovery magic-link email.
 * Deliberately takes only a pre-built URL and a duration — never an
 * applicant id, email, status, or current_step — so the email itself
 * reveals nothing about the applicant's account state to whoever might
 * intercept it, beyond "someone requested a PowerPeople onboarding
 * link." No external images, no tracking pixel, no analytics link.
 */
export function buildApplicantRecoveryEmail(
  input: ApplicantRecoveryEmailInput,
): ApplicantRecoveryEmailContent {
  const { recoveryUrl, expiresInMinutes } = input;
  const safeUrl = escapeHtml(recoveryUrl);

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
                  Sie haben einen Link angefordert, um Ihr PowerPeople-Onboarding fortzusetzen.
                </p>
                <p style="margin:0 0 24px;text-align:center;">
                  <a href="${safeUrl}" style="display:inline-block;background-color:#e40046;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:8px;">
                    Onboarding fortsetzen
                  </a>
                </p>
                <p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Dieser Link ist ${expiresInMinutes} Minuten gültig und kann nur einmal verwendet werden.
                </p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6b6b74;">
                  Falls Sie diesen Link nicht angefordert haben, können Sie diese E-Mail ignorieren.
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
    "Sie haben einen Link angefordert, um Ihr PowerPeople-Onboarding fortzusetzen.",
    "",
    "Onboarding fortsetzen:",
    recoveryUrl,
    "",
    `Dieser Link ist ${expiresInMinutes} Minuten gültig und kann nur einmal verwendet werden.`,
    "",
    "Falls Sie diesen Link nicht angefordert haben, können Sie diese E-Mail ignorieren.",
  ].join("\n");

  return { subject: SUBJECT, html, text };
}
