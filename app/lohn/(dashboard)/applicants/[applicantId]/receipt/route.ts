import { verifyLohnSession } from "@/lib/lohn/session";
import { getLohnReceiptDownload } from "@/lib/lohn/submission-receipt-service";
import { receiptErrorResponse, receiptPdfResponse } from "@/lib/receipt/pdf-response";

export const runtime = "nodejs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Einreichungsnachweis for Lohn: the very same stored PDF Office sees, read-only, and only for an
 * applicant that is a Lohn work item of the caller's branch (the database decides). The bytes are
 * verified against the recorded SHA-256 before they are returned.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ applicantId: string }> },
): Promise<Response> {
  const session = await verifyLohnSession();
  if (!session.valid) return receiptErrorResponse(401);

  const { applicantId } = await params;
  if (!UUID_PATTERN.test(applicantId)) return receiptErrorResponse(404);

  const result = await getLohnReceiptDownload(session.userId, applicantId);
  if (result.status !== "ok") {
    return receiptErrorResponse(result.status === "not_found" ? 404 : result.status === "not_ready" ? 409 : 502);
  }

  const asDownload = new URL(request.url).searchParams.get("download") === "1";
  return receiptPdfResponse(result.bytes, result.filename, asDownload);
}
