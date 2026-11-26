import { timingSafeEqual } from "node:crypto";
import { sendLohnRejectionTestNotification } from "@/lib/lohn/rejection-branch-notification-service";

export const runtime = "nodejs";

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Manual, controlled delivery test of the Lohn rejection branch email. Called
 * by an operator over the loopback interface, with the same secret and
 * network boundary as the document-reminders route. It takes no input: the
 * recipient is LOHN_REJECTION_NOTIFICATION_TEST_RECIPIENT and the content is
 * fictitious. No timer calls it.
 */
export async function POST(request: Request): Promise<Response> {
  const expectedSecret = process.env.DOCUMENT_REMINDER_CRON_SECRET;
  if (!expectedSecret) {
    return jsonError("Not configured.", 503);
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const providedSecret = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
  const expectedBuffer = Buffer.from(expectedSecret);
  const providedBuffer = Buffer.from(providedSecret);
  const isAuthorized =
    expectedBuffer.length === providedBuffer.length && timingSafeEqual(expectedBuffer, providedBuffer);
  if (!isAuthorized) {
    return jsonError("Unauthorized.", 401);
  }

  const result = await sendLohnRejectionTestNotification();
  if (result.status === "not_configured") {
    return jsonError("Not configured.", 503);
  }
  return Response.json(result, { status: result.status === "accepted" ? 200 : 502 });
}
