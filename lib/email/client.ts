import "server-only";
import { Resend } from "resend";

/**
 * Lazy, server-only Resend client. Never instantiated at module load —
 * only when a caller actually sends — so `npm run build` never fails
 * merely because RESEND_API_KEY isn't set in an environment that never
 * sends email (local dev, CI). Mirrors createAdminClient()'s exact
 * lazy-validation shape (lib/supabase/admin.ts).
 */
export function getResendClient(): Resend {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    throw new Error("Missing required environment variable: RESEND_API_KEY");
  }

  return new Resend(apiKey);
}
