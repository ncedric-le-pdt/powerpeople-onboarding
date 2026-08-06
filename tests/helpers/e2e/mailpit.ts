import { readFileSync } from "node:fs";
import { join } from "node:path";

// Reads the local Mailpit web/API port from supabase/config.toml's own
// [local_smtp] section rather than assuming 54324 — per this ticket's
// explicit instruction not to hardcode an endpoint. Falls back to the
// documented Supabase CLI default only if the key is genuinely absent
// (e.g. a future config.toml still uses the default and omits the line
// entirely, since Supabase CLI omits explicit values matching its own
// default in some generated configs).
const DEFAULT_MAILPIT_PORT = 54324;

function readMailpitPort(): number {
  try {
    const configPath = join(process.cwd(), "supabase", "config.toml");
    const contents = readFileSync(configPath, "utf-8");
    const section = contents.split(/\[local_smtp\]/)[1]?.split(/\n\[/)[0] ?? "";
    const match = section.match(/^\s*port\s*=\s*(\d+)/m);
    return match ? Number(match[1]) : DEFAULT_MAILPIT_PORT;
  } catch {
    return DEFAULT_MAILPIT_PORT;
  }
}

export function mailpitBaseUrl(): string {
  return `http://127.0.0.1:${readMailpitPort()}`;
}

export type MailpitMessagesResponse = {
  total: number;
  messages: { To: { Address: string }[]; Subject: string }[];
};

/**
 * Lists messages currently held by the local Mailpit instance. Used in
 * this suite only to *prove* applicant-recovery email does not appear
 * here (see recovery.ts's own header comment) — this app sends that
 * email via Resend, a real external API, never through the local SMTP
 * relay Mailpit intercepts. Kept as real infrastructure, not a stub,
 * in case a future ticket adds a flow that genuinely does go through
 * Supabase Auth's local email (e.g. a real Supabase Auth user signup).
 */
export async function listMailpitMessages(): Promise<MailpitMessagesResponse> {
  const response = await fetch(`${mailpitBaseUrl()}/api/v1/messages`);
  if (!response.ok) {
    throw new Error(`Mailpit request failed with status ${response.status}`);
  }
  return response.json();
}
