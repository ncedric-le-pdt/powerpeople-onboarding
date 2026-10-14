import type { SnapshotAccessEvent, SnapshotField } from "./snapshot";

// German presentation helpers for the receipt. Deterministic: no locale of the host, no "now".
// Timestamps in the snapshot are UTC strings; the receipt shows Berlin local time (the
// applicant's frame of reference) and always the UTC original next to it where it matters.

const BERLIN = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
});

export function formatBerlinDateTime(isoUtc: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return isoUtc;
  const parts = Object.fromEntries(BERLIN.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}.${parts.month}.${parts.year} ${parts.hour}:${parts.minute}:${parts.second} ${parts.timeZoneName}`;
}

export function formatUtcDateTime(isoUtc: string): string {
  return isoUtc.replace(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/, "$3.$2.$1 $4 UTC");
}

export function formatBerlinDate(isoUtc: string): string {
  return formatBerlinDateTime(isoUtc).slice(0, 10);
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export const NO_ENTRY = "Keine Angabe";
export const NOT_APPLICABLE = "Nicht anwendbar (Frage wurde nicht gestellt)";

export type FormattedField = { value: string; note?: string };

/** The displayed value of one snapshot field. Never invents a value for an absent answer. */
export function formatFieldValue(field: SnapshotField): FormattedField {
  switch (field.status) {
    case "not_applicable":
      return { value: NOT_APPLICABLE };
    case "not_answered":
      return {
        value: field.empty_label ?? (field.required ? "Nicht beantwortet" : NO_ENTRY),
      };
    case "answered":
    case "derived": {
      const note = field.status === "derived" ? "Automatisch ermittelt, nicht vom Bewerber eingegeben." : undefined;
      return { value: displayValue(field), ...(note ? { note } : {}) };
    }
  }
}

function displayValue(field: SnapshotField): string {
  const raw = field.value;
  if (typeof field.value_label === "string" && field.value_label !== "") {
    if (field.value_offered === false) return `${field.value_label} (frühere Auswahlmöglichkeit)`;
    return field.value_label;
  }
  if (typeof raw === "boolean") return raw ? "Ja" : "Nein";
  if (typeof raw === "number") return String(raw);
  if (typeof raw === "string") {
    const date = ISO_DATE.exec(raw);
    if (date) return `${date[3]}.${date[2]}.${date[1]}`;
    if (ISO_TIMESTAMP.test(raw)) return formatBerlinDateTime(raw);
    return raw;
  }
  if (raw === null || raw === undefined) return NO_ENTRY;
  return JSON.stringify(raw);
}

export const ACCESS_METHOD_LABELS: Record<string, string> = {
  self_start: "Selbstregistrierung über die Startseite",
  zvoove_import: "Anlage durch zvoove-Import",
  invitation_link: "Einladungslink",
  invitation_reminder_link: "Link aus einer Einladungs-Erinnerung",
  document_reminder_link: "Link aus einer Dokument-Erinnerung",
  recovery_link: "Zugangslink (Wiederherstellung)",
  unknown: "Unbekannt",
};

// How the access method was established. Anything but a recorded reference is shown as
// "abgeleitet" (inferred) - never as verified identity evidence.
export const ACCESS_BASIS_LABELS: Record<string, string> = {
  recorded_reference: "aufgezeichnet (Verweis auf einen versendeten Link)",
  inferred_shape: "abgeleitet (aus der Art der Anlage des Vorgangs)",
  inferred_residual: "abgeleitet (kein Verweis auf einen versendeten Link gefunden)",
  none: "nicht bestimmbar",
};

export function describeAccessEvent(event: SnapshotAccessEvent): string {
  if (event.status === "not_recorded") return "Nicht erfasst";
  const method = ACCESS_METHOD_LABELS[event.method] ?? "Unbekannt";
  const basis = ACCESS_BASIS_LABELS[event.basis] ?? "nicht bestimmbar";
  const at = event.at ?? event.established_at;
  return [method, `Ermittlung: ${basis}`, at ? `Zeitpunkt: ${formatBerlinDateTime(at)}` : null]
    .filter((line): line is string => line !== null)
    .join("\n");
}

export const DOCUMENT_STATUS_LABELS: Record<string, string> = {
  uploaded: "Hochgeladen",
  verified: "Geprüft",
  rejected: "Abgelehnt",
};

export const DOCUMENT_SIDE_LABELS: Record<string, string> = {
  front: "Vorderseite",
  back: "Rückseite",
};

export function formatFileSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number") return "–";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(".", ",")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}
