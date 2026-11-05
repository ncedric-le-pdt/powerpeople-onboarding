import { formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import type { OfficeDocumentIssue, OfficeExportStage, OfficeZvooveExportNextAction } from "@/lib/office/zvoove-export-service";

// Safe German wording for the pieces of an export result Office sees next to
// the headline message: where it stopped, why a document did not settle, and
// what to do next. Pure and closed: every input is a member of a fixed
// vocabulary produced server-side, never response content.

const STAGE_LABELS: Record<OfficeExportStage, string> = {
  claim: "Vorbereitung der Übertragung",
  identity: "Prüfung der zvoove-Identität",
  mapping: "Aufbereitung der Daten",
  write: "Schreiben nach zvoove",
  verification: "Rückprüfung in zvoove",
  documents: "Dokumenten-Upload",
  receipt: "Einreichungsnachweis",
};

const NEXT_ACTION_TEXT: Record<OfficeZvooveExportNextAction, string | null> = {
  none: null,
  retry_later: "Bitte versuchen Sie es in einigen Minuten erneut.",
  correct_data: "Bitte prüfen und korrigieren Sie die Daten und versuchen Sie es erneut.",
  manual_review: "Bitte wenden Sie sich an einen Administrator.",
};

const REASON_TEXT: Record<NonNullable<OfficeDocumentIssue["reason"]>, string> = {
  source_unreadable: "Die gespeicherte Datei konnte nicht gelesen werden.",
  too_large: "Das Dokument überschreitet das zvoove-Limit von 10 MB.",
  conversion_failed: "Das Dokument konnte nicht in ein PDF umgewandelt werden.",
  upload_rejected: "zvoove hat den Upload abgelehnt.",
  upload_failed: "Der Upload nach zvoove ist fehlgeschlagen. Es kann erneut versucht werden.",
  uncertain: "Das Ergebnis ist unklar und muss mit zvoove abgeglichen werden.",
  presence_unknown: "Es konnte nicht geprüft werden, ob die Datei bereits in zvoove liegt. Es wurde nichts gesendet.",
  claim_time_budget: "Nicht mehr genug Zeit in diesem Durchlauf; bitte erneut übertragen.",
  destination_not_configured: "Das Übertragungsziel in zvoove ist nicht eingerichtet (PE-/Kontakt-Konfiguration prüfen).",
  receipt_not_ready: "Der Einreichungsnachweis ist noch nicht erstellt. Bitte erst erstellen lassen und dann erneut übertragen.",
};

const FAILURE_STAGE_LABELS: Record<NonNullable<OfficeDocumentIssue["stage"]>, string> = {
  precheck: "Vorprüfung",
  contact_lookup: "Kontakt-Suche",
  contact_create: "Kontakt-Anlage",
  file_listing: "Dateiliste",
  file_upload: "Upload",
  file_readback: "Rückprüfung",
};

export function describeExportStage(stage: OfficeExportStage | undefined): string | null {
  return stage ? `Betroffener Schritt: ${STAGE_LABELS[stage]}.` : null;
}

export function describeNextAction(nextAction: OfficeZvooveExportNextAction): string | null {
  return NEXT_ACTION_TEXT[nextAction];
}

/** One line per document that did not settle: label, safe reason, failed step. */
export function describeDocumentIssues(issues: OfficeDocumentIssue[] | undefined): string[] {
  return (issues ?? []).map((issue) => {
    const reason = issue.reason ? REASON_TEXT[issue.reason] : issue.outcome === "reconciliation_required" ? REASON_TEXT.uncertain : REASON_TEXT.upload_failed;
    const stage = issue.stage ? ` (Schritt: ${FAILURE_STAGE_LABELS[issue.stage]})` : "";
    return `${formatDocumentTypeLabel(issue.documentType)}: ${reason}${stage}`;
  });
}

/** Headline texts of the codes added for identity problems, shared by both export controls. */
export const IDENTITY_UNVERIFIED_MESSAGE =
  "Die zvoove-Identität konnte nicht geprüft werden (zvoove war nicht erreichbar oder hat nicht geantwortet). Es wurde nichts übertragen.";
export const RESPONSE_INCOMPATIBLE_MESSAGE =
  "Das Antwortformat von zvoove war nicht kompatibel, die Identität konnte nicht geprüft werden. Es wurde nichts übertragen.";
