import { verifyOfficeSession } from "@/lib/office/session";
import { generateApplicantExport } from "@/lib/office/applicant-export-service";

// jszip needs real Node APIs (Buffer) — this route can never run on the
// Edge runtime.
export const runtime = "nodejs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_AUTHORIZED_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const INVALID_APPLICANT_MESSAGE = "Ungültige Bewerber-ID.";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * POST, not GET: generating an export is a real side effect (an
 * applicant_export_history row and an incremented version get created
 * on every successful call, see the migration), so this is deliberately
 * not a plain-link/GET download the browser could revisit, prefetch, or
 * re-issue on refresh without the user meaning to trigger another export.
 * The "Dokumente herunterladen" button (components/office/export-actions.tsx) calls
 * this via fetch() and turns the binary response into a Blob download
 * itself — see that component for why (no signed URL/redirect exists to
 * open in a popup the way document downloads do; the ZIP is generated
 * fresh on every call, never stored).
 *
 * Every byte of the response is produced by generateApplicantExport()
 * server-side, in memory — this route never touches Supabase Storage or
 * the database directly, and never sees a storage_path.
 *
 * No explicit Origin-header/CSRF check: the office session cookie's own
 * SameSite=Lax default (set by @supabase/ssr, never overridden anywhere
 * in this project) already stops a genuine cross-site POST from ever
 * carrying it, matching the security posture every other mutation in
 * this codebase already relies on — none of them use a CSRF token
 * scheme either.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ applicantId: string }> },
): Promise<Response> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return jsonError(NOT_AUTHORIZED_MESSAGE, 401);
  }

  const { applicantId } = await params;
  if (!UUID_PATTERN.test(applicantId)) {
    return jsonError(INVALID_APPLICANT_MESSAGE, 404);
  }

  const result = await generateApplicantExport(applicantId, session.userId, session.branch);
  if (!result.success) {
    return jsonError(result.error, 422);
  }

  // filename* (RFC 5987) carries the real UTF-8 name (umlauts included);
  // the plain filename= fallback is ASCII-only for browsers that ignore
  // filename* — never leaves the value un-encoded in either header.
  const asciiFallback = result.filename.replace(/[^\x20-\x7e]/g, "_");
  const contentDisposition = `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`;

  return new Response(new Uint8Array(result.zipBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDisposition,
      "Content-Length": String(result.zipBuffer.byteLength),
      "Cache-Control": "no-store",
    },
  });
}
