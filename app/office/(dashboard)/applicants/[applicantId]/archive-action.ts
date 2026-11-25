"use server";

import { verifyOfficeSession } from "@/lib/office/session";
import { ARCHIVE_REASON_MAX_LENGTH, archiveApplicantAsOffice } from "@/lib/office/archive-service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OfficeArchiveApplicantActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * Office "Archivieren" for an applicant that has not been exported to Lohn. The Office session is verified here
 * (a Server Action is its own endpoint); the database enforces branch ownership, the reason and the export-state
 * rule ("exported_to_lohn": only Lohn may archive those), so a manipulated request cannot get around it. Archiving
 * deletes nothing and implies no rejection or withdrawal; Wiederherstellen and the archive views belong to Lohn.
 */
export async function archiveApplicantAsOfficeAction(applicantId: string, reason: string): Promise<OfficeArchiveApplicantActionResult> {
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
    result = await archiveApplicantAsOffice(applicantId, session.userId, session.branch, trimmed);
  } catch {
    return { success: false, error: "Die Archivierung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
  }
  if (result === "archived") {
    return { success: true, message: "Archiviert. Alle Daten und der Verlauf sind unverändert. Das Archiv verwaltet Lohn." };
  }
  if (result === "already_archived") {
    return { success: true, message: "Diese:r Bewerber:in ist bereits archiviert." };
  }
  if (result === "exported_to_lohn") {
    return { success: false, error: "Diese:r Bewerber:in wurde bereits an Lohn übergeben. Nur Lohn kann sie:ihn archivieren." };
  }
  if (result === "export_in_flight") {
    return { success: false, error: "Ein Export läuft oder ist noch nicht abgeschlossen. Bitte später erneut versuchen." };
  }
  return { success: false, error: "Diese Aktion ist für diese:n Bewerber:in nicht verfügbar." };
}
