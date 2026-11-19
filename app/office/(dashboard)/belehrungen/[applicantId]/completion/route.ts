import { verifyOfficeSession } from "@/lib/office/session";
import { getOfficeCompletionDownload } from "@/lib/belehrungen/completion/service";
import { receiptErrorResponse, receiptPdfResponse } from "@/lib/receipt/pdf-response";

export const runtime = "nodejs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Belehrungen completion PDF of one employee: the stored, immutable file, verified against its
 * recorded SHA-256 before a single byte is returned. GET (read-only); `?download=1` serves an
 * attachment. Session and branch are re-verified here - this route trusts no layout gate.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ applicantId: string }> },
): Promise<Response> {
  const session = await verifyOfficeSession();
  if (!session.valid) return receiptErrorResponse(401);

  const { applicantId } = await params;
  if (!UUID_PATTERN.test(applicantId)) return receiptErrorResponse(404);

  const result = await getOfficeCompletionDownload(applicantId, session.branch);
  if (result.status !== "ok") {
    return receiptErrorResponse(result.status === "not_found" ? 404 : result.status === "not_ready" ? 409 : 502);
  }

  const asDownload = new URL(request.url).searchParams.get("download") === "1";
  return receiptPdfResponse(result.bytes, result.filename, asDownload);
}
