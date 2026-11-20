"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import { ARCHIVE_REASON_MAX_LENGTH, archiveApplicant, restoreApplicant } from "@/lib/office/archive-service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RestoreApplicantActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * "Wiederherstellen": verifies the Office session, then lets the database
 * check branch authorization and that the record still exists. Restoring only
 * lifts the archive state; it never reopens a submission, resets onboarding,
 * recreates documents or starts an export.
 */
export async function restoreApplicantAction(applicantId: string): Promise<RestoreApplicantActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an." };
  }
  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: "Diese Aktion ist nicht verfügbar." };
  }
  let result;
  try {
    result = await restoreApplicant(applicantId, session.userId, session.branch);
  } catch {
    return { success: false, error: "Die Wiederherstellung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
  }
  if (result === "restored") {
    return { success: true, message: "Wiederhergestellt. Alle Daten und der Verlauf sind unverändert." };
  }
  if (result === "not_archived") {
    return { success: true, message: "Diese:r Bewerber:in ist nicht (mehr) archiviert." };
  }
  return { success: false, error: "Diese Aktion ist für diese:n Bewerber:in nicht verfügbar." };
}

export type ArchiveApplicantActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * "Archivieren": Office session verified server-side, reason mandatory, branch
 * and export-in-flight rules enforced by the database. Archiving deletes
 * nothing; documents, export history and zvoove links stay intact.
 */
export async function archiveApplicantAction(applicantId: string, reason: string): Promise<ArchiveApplicantActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) {
    return { success: false, error: "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an." };
  }
  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: "Diese Aktion ist nicht verfügbar." };
  }
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (trimmed === "") {
    return { success: false, error: "Bitte geben Sie einen Grund für die Archivierung an." };
  }
  if (trimmed.length > ARCHIVE_REASON_MAX_LENGTH) {
    return { success: false, error: `Der Grund darf höchstens ${ARCHIVE_REASON_MAX_LENGTH} Zeichen lang sein.` };
  }
  let result;
  try {
    result = await archiveApplicant(applicantId, session.userId, session.branch, trimmed);
  } catch {
    return { success: false, error: "Die Archivierung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
  }
  if (result === "archived") {
    return { success: true, message: "Archiviert. Alle Daten und der Verlauf sind unverändert." };
  }
  if (result === "already_archived") {
    return { success: true, message: "Diese:r Bewerber:in ist bereits archiviert." };
  }
  if (result === "export_in_flight") {
    return { success: false, error: "Ein Export läuft oder ist noch nicht abgeschlossen. Bitte später erneut versuchen." };
  }
  return { success: false, error: "Diese Aktion ist für diese:n Bewerber:in nicht verfügbar." };
}
