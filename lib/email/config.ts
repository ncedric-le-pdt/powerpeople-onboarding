import "server-only";

/**
 * Single source of truth for sender identity and the shared email footer.
 *
 * Nothing here invents company data: the sending address comes from the
 * existing RECOVERY_EMAIL_FROM variable, and the optional contact/legal
 * links only render when an administrator configures them (see
 * .env.example). All values are read lazily so `next build` never needs
 * them.
 */

export const EMAIL_BRAND_NAME = "Power People";
export const EMAIL_BRAND_COLOR = "#e40046";
export const EMAIL_LANGUAGE = "de";

/** The sender's display name is always this, whatever RECOVERY_EMAIL_FROM carries. */
export const EMAIL_SENDER_DISPLAY_NAME = "Power People";

export type EmailSender = {
  /** `Power People <address>` — safe to pass to the provider as `from`. */
  from: string;
  /** Present only when EMAIL_REPLY_TO holds a valid address. */
  replyTo?: string;
};

const ADDRESS_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * Extracts the bare address from `addr` or `Name <addr>`. Rejects control
 * characters outright (header-injection defence) and anything that is not
 * a plain address.
 */
export function extractEmailAddress(value: string | undefined | null): string | null {
  if (!value) return null;
  if (/[\r\n\u0000-\u001f\u007f]/.test(value)) return null;
  const trimmed = value.trim();
  const angle = trimmed.match(/<([^<>]+)>\s*$/);
  const candidate = (angle ? angle[1] : trimmed).trim();
  return ADDRESS_PATTERN.test(candidate) ? candidate : null;
}

/** Returns null when RECOVERY_EMAIL_FROM is missing or not a valid address. */
export function resolveEmailSender(env: Record<string, string | undefined> = process.env): EmailSender | null {
  const address = extractEmailAddress(env.RECOVERY_EMAIL_FROM);
  if (!address) return null;
  const replyTo = extractEmailAddress(env.EMAIL_REPLY_TO) ?? undefined;
  return { from: `${EMAIL_SENDER_DISPLAY_NAME} <${address}>`, ...(replyTo ? { replyTo } : {}) };
}

export type EmailFooterLink = { label: string; url: string };

export type EmailFooterConfig = {
  /** A mailto: or https: address recipients can use for questions, if configured. */
  supportEmail: string | null;
  links: EmailFooterLink[];
};

/**
 * An absolute https URL, or a loopback http URL for local development.
 * Anything else (javascript:, data:, relative, userinfo, control chars)
 * is rejected.
 */
export function isSafeEmailUrl(value: string): boolean {
  if (/[\u0000- \u007f]/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]");
}

export function getEmailFooterConfig(env: Record<string, string | undefined> = process.env): EmailFooterConfig {
  const supportEmail = extractEmailAddress(env.EMAIL_SUPPORT_ADDRESS);
  const links: EmailFooterLink[] = [];
  const privacy = env.EMAIL_PRIVACY_URL?.trim();
  if (privacy && isSafeEmailUrl(privacy)) links.push({ label: "Datenschutz", url: privacy });
  const imprint = env.EMAIL_IMPRINT_URL?.trim();
  if (imprint && isSafeEmailUrl(imprint)) links.push({ label: "Impressum", url: imprint });
  return { supportEmail, links };
}
