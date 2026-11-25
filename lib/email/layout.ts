import "server-only";
import {
  EMAIL_BRAND_COLOR,
  EMAIL_BRAND_NAME,
  EMAIL_LANGUAGE,
  getEmailFooterConfig,
  isSafeEmailUrl,
} from "@/lib/email/config";

/**
 * Shared transactional email layout. Templates describe their content as
 * typed blocks; this module renders the HTML and the plain-text part from
 * the same blocks, so the two can never drift and every dynamic value is
 * escaped in exactly one place.
 *
 * Deliberately no images, no remote resources, no scripts, no tracking.
 */

export class EmailContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailContentError";
  }
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function assertSafeUrl(url: string): string {
  if (!isSafeEmailUrl(url)) {
    throw new EmailContentError("INVALID_LINK");
  }
  return url;
}

export type EmailListItem = {
  text: string;
  /** Secondary line under the item whose whole text is a link (external provider hint). */
  note?: { text: string; url: string; caption?: string };
};

export type EmailBlock =
  | { type: "paragraph"; text: string }
  | { type: "list"; items: EmailListItem[] }
  | { type: "quote"; label?: string; text: string }
  | { type: "button"; label: string; url: string }
  | { type: "small"; text: string };

export type EmailDocument = {
  subject: string;
  /** Short inbox preview text. Must not contain personal data. */
  preheader: string;
  greeting: string;
  blocks: EmailBlock[];
  /** One sentence telling the recipient why they get this email. */
  reason: string;
};

export type RenderedEmail = { subject: string; html: string; text: string };

const FONT = "Arial,Helvetica,sans-serif";
const TEXT_COLOR = "#33333c";
const MUTED_COLOR = "#5f5f69";

function renderBlockHtml(block: EmailBlock): string {
  switch (block.type) {
    case "paragraph":
      return `<p style="margin:0 0 16px;font-size:16px;line-height:1.5;">${escapeHtml(block.text)}</p>`;
    case "small":
      return `<p class="pp-muted" style="margin:0 0 12px;font-size:13px;line-height:1.5;color:${MUTED_COLOR};">${escapeHtml(block.text)}</p>`;
    case "quote": {
      const label = block.label
        ? `<p class="pp-muted" style="margin:0 0 6px;font-size:13px;line-height:1.5;color:${MUTED_COLOR};">${escapeHtml(block.label)}</p>`
        : "";
      return `${label}<p class="pp-quote" style="margin:0 0 16px;padding:12px 16px;background-color:#f4f4f6;border-left:4px solid ${EMAIL_BRAND_COLOR};font-size:16px;line-height:1.5;">${escapeHtml(block.text).replace(/\r?\n/g, "<br>")}</p>`;
    }
    case "list": {
      const items = block.items
        .map((item) => {
          const note = item.note
            ? `<br><a href="${escapeHtml(assertSafeUrl(item.note.url))}" style="font-size:14px;line-height:1.5;color:${EMAIL_BRAND_COLOR};text-decoration:underline;">${escapeHtml(item.note.text)}</a>${
                item.note.caption
                  ? `<br><span class="pp-muted" style="font-size:12px;line-height:1.5;color:${MUTED_COLOR};">${escapeHtml(item.note.caption)}</span>`
                  : ""
              }`
            : "";
          return `<li style="margin:0 0 8px;">${escapeHtml(item.text)}${note}</li>`;
        })
        .join("");
      return `<ul style="margin:0 0 20px;padding-left:20px;font-size:16px;line-height:1.5;">${items}</ul>`;
    }
    case "button": {
      const url = escapeHtml(assertSafeUrl(block.url));
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px auto 16px;"><tr><td align="center" bgcolor="${EMAIL_BRAND_COLOR}" style="border-radius:8px;background-color:${EMAIL_BRAND_COLOR};"><a href="${url}" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(block.label)}</a></td></tr></table>
<p class="pp-muted" style="margin:0 0 20px;font-size:12px;line-height:1.5;color:${MUTED_COLOR};text-align:center;">Falls die Schaltfläche nicht funktioniert, kopieren Sie diesen Link in Ihren Browser:<br><a href="${url}" style="color:${MUTED_COLOR};word-break:break-all;">${url}</a></p>`;
    }
  }
}

function renderBlockText(block: EmailBlock): string {
  switch (block.type) {
    case "paragraph":
    case "small":
      return block.text;
    case "quote":
      return [block.label, block.text].filter(Boolean).join("\n");
    case "list":
      return block.items
        .map((item) => {
          const note = item.note
            ? `\n  ${item.note.text}\n  ${assertSafeUrl(item.note.url)}${item.note.caption ? `\n  ${item.note.caption}` : ""}`
            : "";
          return `- ${item.text}${note}`;
        })
        .join("\n");
    case "button":
      return `${block.label}:\n${assertSafeUrl(block.url)}`;
  }
}

export function renderEmail(doc: EmailDocument): RenderedEmail {
  const footer = getEmailFooterConfig();
  const footerLinks = footer.links
    .map((link) => `<a href="${escapeHtml(link.url)}" style="color:${MUTED_COLOR};">${escapeHtml(link.label)}</a>`)
    .join(" &middot; ");
  const supportHtml = footer.supportEmail
    ? `<p class="pp-muted" style="margin:0 0 8px;font-size:13px;line-height:1.5;color:${MUTED_COLOR};">Bei Fragen erreichen Sie uns unter <a href="mailto:${escapeHtml(footer.supportEmail)}" style="color:${MUTED_COLOR};">${escapeHtml(footer.supportEmail)}</a>.</p>`
    : `<p class="pp-muted" style="margin:0 0 8px;font-size:13px;line-height:1.5;color:${MUTED_COLOR};">Bei Fragen wenden Sie sich gerne an unser Team.</p>`;

  const html = `
<!doctype html>
<html lang="${EMAIL_LANGUAGE}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <meta name="supported-color-schemes" content="light dark">
    <title>${escapeHtml(doc.subject)}</title>
    <style>
      @media (prefers-color-scheme: dark) {
        .pp-body { background-color:#16161a !important; }
        .pp-card { background-color:#1f1f25 !important; }
        .pp-text, .pp-card p, .pp-card li { color:#ececf1 !important; }
        .pp-muted, .pp-muted a { color:#b4b4be !important; }
        .pp-quote { background-color:#2a2a32 !important; }
      }
      @media only screen and (max-width:620px) {
        .pp-card { padding:24px 20px !important; }
      }
    </style>
  </head>
  <body class="pp-body" style="margin:0;padding:0;background-color:#f4f4f6;font-family:${FONT};color:${TEXT_COLOR};">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escapeHtml(doc.preheader)}&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="pp-body" style="background-color:#f4f4f6;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;">
            <tr>
              <td style="padding:0 4px 12px;font-family:${FONT};font-size:18px;font-weight:bold;color:${EMAIL_BRAND_COLOR};">${escapeHtml(EMAIL_BRAND_NAME)}</td>
            </tr>
            <tr>
              <td class="pp-card pp-text" style="background-color:#ffffff;border-radius:12px;padding:32px;font-family:${FONT};color:${TEXT_COLOR};">
                <p style="margin:0 0 16px;font-size:16px;line-height:1.5;">${escapeHtml(doc.greeting)}</p>
                ${doc.blocks.map(renderBlockHtml).join("\n                ")}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 4px 0;font-family:${FONT};">
                <p class="pp-muted" style="margin:0 0 8px;font-size:13px;line-height:1.5;color:${MUTED_COLOR};">${escapeHtml(doc.reason)}</p>
                ${supportHtml}
                ${footerLinks ? `<p class="pp-muted" style="margin:0 0 8px;font-size:13px;line-height:1.5;color:${MUTED_COLOR};">${footerLinks}</p>` : ""}
                <p class="pp-muted" style="margin:0;font-size:12px;line-height:1.5;color:${MUTED_COLOR};">${escapeHtml(EMAIL_BRAND_NAME)}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
`.trim();

  const footerText = [
    doc.reason,
    footer.supportEmail ? `Bei Fragen erreichen Sie uns unter ${footer.supportEmail}.` : "Bei Fragen wenden Sie sich gerne an unser Team.",
    ...footer.links.map((link) => `${link.label}: ${link.url}`),
    EMAIL_BRAND_NAME,
  ].join("\n");

  const text = [doc.greeting, "", ...doc.blocks.flatMap((block) => [renderBlockText(block), ""]), "--", footerText].join("\n");

  return { subject: doc.subject, html, text };
}

/** `Hallo Eva,` when a first name is known, otherwise `Guten Tag,`. */
export function formatGreeting(firstName: string | null | undefined): string {
  const name = firstName?.trim();
  return name ? `Hallo ${name},` : "Guten Tag,";
}
