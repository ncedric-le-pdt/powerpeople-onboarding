"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import {
  getOfficeZvooveExportAttemptDetails,
  type ZvooveExportAttemptEntry,
} from "@/lib/office/zvoove-export-history-service";

const NOT_AUTHORIZED_ERROR_MESSAGE = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const ATTEMPT_DETAILS_ERROR_MESSAGE = "Die Details dieser zvoove-Übertragung konnten nicht geladen werden.";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ZvooveExportAttemptDetailsActionResult =
  | { success: true; attempt: ZvooveExportAttemptEntry }
  | { success: false; error: string };

/**
 * Inline details for one Zvoove row of the global Exportverlauf, loaded
 * on demand when the row is expanded. Re-verifies the Office session
 * itself (a Server Action is its own endpoint), and only ever passes the
 * session's own branch — never a browser-supplied one. A malformed id, a
 * nonexistent attempt and another branch's attempt all return the same
 * generic error.
 */
export async function getZvooveExportAttemptDetailsAction(attemptId: string): Promise<ZvooveExportAttemptDetailsActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED_ERROR_MESSAGE };
  }

  if (typeof attemptId !== "string" || !UUID_PATTERN.test(attemptId)) {
    return { success: false, error: ATTEMPT_DETAILS_ERROR_MESSAGE };
  }

  try {
    const attempt = await getOfficeZvooveExportAttemptDetails(attemptId, session.branch);
    return { success: true, attempt };
  } catch {
    return { success: false, error: ATTEMPT_DETAILS_ERROR_MESSAGE };
  }
}
