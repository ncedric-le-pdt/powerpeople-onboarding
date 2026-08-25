import "server-only";

// Shared between document-reminder.ts and office-missing-documents-request.ts
// only — lib/email/templates/applicant-recovery.ts already existed before
// this ticket with its own near-identical layout, and is left completely
// untouched (out of this ticket's scope) rather than retrofitted onto
// this helper.

/**
 * Minimal, dependency-free HTML escaping — same implementation as
 * applicant-recovery.ts's own escapeHtml, duplicated rather than
 * imported since that file is not meant to become a shared module for
 * this ticket's own reasons (see this file's header comment). Used for
 * every dynamic value these two templates interpolate: the resume URL
 * and each missing-document display label.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Renders the missing-document list as an HTML <ul> and a matching
 * plain-text bullet list. Never hardcodes a document name — callers
 * pass already-resolved display labels (formatDocumentTypeLabel, the
 * exact same lookup every other part of this app already uses), this
 * function only handles the list markup and escaping.
 */
export function renderMissingDocumentsHtml(labels: string[]): string {
  return `<ul style="margin:0 0 24px;padding-left:20px;font-size:15px;line-height:1.6;">${labels
    .map((label) => `<li>${escapeHtml(label)}</li>`)
    .join("")}</ul>`;
}

export function renderMissingDocumentsText(labels: string[]): string {
  return labels.map((label) => `- ${label}`).join("\n");
}

/**
 * Shared card-on-grey-background layout, identical visual language to
 * applicant-recovery.ts's own template (same colors, same button
 * style) — intentionally not a shared component import, just the same
 * hand-copied HTML shape, so each template file stays a single,
 * self-contained, easily-reviewed unit exactly like every other email
 * template in this codebase.
 */
export function renderButtonEmailHtml(input: {
  bodyHtml: string;
  buttonUrl: string;
  buttonLabel: string;
  footerHtml: string;
}): string {
  const safeUrl = escapeHtml(input.buttonUrl);
  return `
<!doctype html>
<html lang="de">
  <body style="margin:0;padding:0;background-color:#f7f7f8;font-family:Arial,Helvetica,sans-serif;color:#44444f;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f7f7f8;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" style="max-width:480px;background-color:#ffffff;border-radius:16px;padding:32px;">
            <tr>
              <td>
                ${input.bodyHtml}
                <p style="margin:0 0 24px;text-align:center;">
                  <a href="${safeUrl}" style="display:inline-block;background-color:#e40046;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:8px;">
                    ${escapeHtml(input.buttonLabel)}
                  </a>
                </p>
                ${input.footerHtml}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
`.trim();
}
