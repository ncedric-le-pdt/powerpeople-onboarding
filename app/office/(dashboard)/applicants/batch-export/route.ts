import { verifyOfficeSession } from "@/lib/office/session";
import { generateBatchApplicantExport } from "@/lib/office/batch-export-service";

// jszip/exceljs need real Node APIs (Buffer) — same constraint as the
// single-applicant export route, same fix.
export const runtime = "nodejs";

const NOT_AUTHORIZED_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const INVALID_REQUEST_MESSAGE = "Ungültige Anfrage.";

const MAX_BATCH_SIZE = 200;

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

type BatchExportRequestBody = { applicantIds?: unknown };

/**
 * Parses and shape-validates the request body only enough to hand a
 * string[] on to generateBatchApplicantExport — that function is the
 * one actually responsible for treating every id as untrusted (UUID
 * validation, dedup, server-side re-fetch/re-check). This route only
 * rejects a body that isn't even the right JSON shape (not an object,
 * applicantIds missing/not an array/not all strings) or an
 * implausibly large array, both of which are about protecting against
 * a malformed request, not about applicant eligibility.
 */
function parseApplicantIds(body: unknown): string[] | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const { applicantIds } = body as BatchExportRequestBody;
  if (!Array.isArray(applicantIds) || applicantIds.length === 0 || applicantIds.length > MAX_BATCH_SIZE) {
    return null;
  }
  if (!applicantIds.every((id): id is string => typeof id === "string")) {
    return null;
  }
  return applicantIds;
}

/**
 * POST, not GET — same reasoning as the single-applicant export route:
 * a real side effect (applicant_export_history rows) must never be
 * triggerable by a plain link/prefetch/refresh. No Office UI calls
 * this any more: the applicant list's bulk button
 * (components/office/batch-export-button.tsx) now transfers the
 * selection to zvoove instead, and document download is available only
 * per applicant on the detail page (ExportActions).
 *
 * Every byte of the response is produced by
 * generateBatchApplicantExport() server-side, in memory — this route
 * never touches Supabase Storage or the database directly, and never
 * sees a storage_path or a raw backend error.
 */
export async function POST(request: Request): Promise<Response> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return jsonError(NOT_AUTHORIZED_MESSAGE, 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(INVALID_REQUEST_MESSAGE, 400);
  }

  const applicantIds = parseApplicantIds(body);
  if (applicantIds === null) {
    return jsonError(INVALID_REQUEST_MESSAGE, 400);
  }

  const result = await generateBatchApplicantExport(applicantIds, session.userId, session.branch);
  if (!result.success) {
    return jsonError(result.error, 422);
  }

  // filename* (RFC 5987) mirrors the single-export route's own encoding
  // — the outer batch filename is ASCII-only by construction
  // (buildBatchExportZipFilename never includes a name segment), but
  // this keeps both routes byte-for-byte consistent rather than special
  // casing one of them.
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
