"use server";

import { verifyLohnSession } from "@/lib/lohn/session";
import { archiveLohnApplicant, resolveLohnRetentionReview, restoreLohnApplicant } from "@/lib/lohn/archive-service";
import { ARCHIVE_REASON_MAX_LENGTH, RETENTION_NOTE_MAX_LENGTH } from "@/lib/office/archive-service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_AVAILABLE = "Diese Aktion ist nicht verfügbar.";
const NOT_AUTHORIZED = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";

// Archive management belongs to Lohn. Every action re-verifies the Lohn session itself (a Server Action is its own
// callable endpoint and must not rely on the layout gate); an Office session (no lohn_users row) fails here. The
// user id handed to the database always comes from that verified session, and the database derives the branch from
// it, so a caller can never act on another branch.

export type RestoreApplicantActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * "Wiederherstellen": lets the database check branch authorization and that the record still exists. Restoring
 * only lifts the archive state; it never reopens a submission, resets onboarding, recreates documents or starts an
 * export.
 */
export async function restoreApplicantAction(applicantId: string): Promise<RestoreApplicantActionResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED };
  }
  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: NOT_AVAILABLE };
  }
  let result;
  try {
    result = await restoreLohnApplicant(session.userId, applicantId);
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
 * "Archivieren": reason mandatory, branch and export-in-flight rules enforced by the database. Archiving deletes
 * nothing; documents, export history and zvoove links stay intact.
 */
export async function archiveApplicantAction(applicantId: string, reason: string): Promise<ArchiveApplicantActionResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED };
  }
  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: NOT_AVAILABLE };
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
    result = await archiveLohnApplicant(session.userId, applicantId, trimmed);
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

export type ResolveRetentionReviewActionResult = { success: true; message: string } | { success: false; error: string };

/**
 * "Prüfung abschließen": note mandatory, branch ownership and the "still outstanding" condition enforced by the
 * database (one recorded completion even under concurrency). The applicant stays in Archiv. This never deletes or
 * authorizes the deletion of anything.
 */
export async function resolveRetentionReviewAction(applicantId: string, note: string): Promise<ResolveRetentionReviewActionResult> {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return { success: false, error: NOT_AUTHORIZED };
  }
  if (typeof applicantId !== "string" || !UUID_PATTERN.test(applicantId)) {
    return { success: false, error: NOT_AVAILABLE };
  }
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (trimmed === "") {
    return { success: false, error: "Bitte geben Sie eine Begründung für den Abschluss der Prüfung an." };
  }
  if (trimmed.length > RETENTION_NOTE_MAX_LENGTH) {
    return { success: false, error: `Die Begründung darf höchstens ${RETENTION_NOTE_MAX_LENGTH} Zeichen lang sein.` };
  }
  let result;
  try {
    result = await resolveLohnRetentionReview(session.userId, applicantId, trimmed);
  } catch {
    return { success: false, error: "Der Abschluss der Prüfung ist fehlgeschlagen. Bitte versuchen Sie es erneut." };
  }
  if (result === "resolved") {
    return { success: true, message: "Prüfung abgeschlossen. Die Person bleibt in der Aufbewahrung, solange etwas offen ist." };
  }
  if (result === "already_resolved") {
    return { success: true, message: "Diese Prüfung ist bereits abgeschlossen." };
  }
  if (result === "not_outstanding" || result === "not_archived") {
    return { success: false, error: "Für diese Person ist keine offene Aufbewahrungsprüfung mehr vorhanden." };
  }
  return { success: false, error: "Diese Aktion ist für diese:n Bewerber:in nicht verfügbar." };
}
