// The applicant-facing document upload limits, in ONE place. The ceiling is
// enforced in the browser and the Server Action; prepare_document_upload and
// the storage bucket stay at their hard cap of 10485760 bytes, so the
// configurable ceiling can only be lowered from there, never raised.
// zvoove accepts documents below 10 MB, which is why the default is 9 MB: a
// single file within the ceiling can be sent to zvoove as it is. The final
// size of what is sent is checked again at export (zvoove/outbound/
// export-size-limit.ts); older files above the ceiling stay untouched.
//
// Pure — safe to import from client components.

const STORAGE_HARD_CAP_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_DOCUMENT_FILE_SIZE_BYTES = 9 * 1024 * 1024;
const MIN_MAX_DOCUMENT_FILE_SIZE_BYTES = 1024 * 1024;

/**
 * NEXT_PUBLIC_DOCUMENT_MAX_UPLOAD_BYTES (a whole number of bytes), clamped to
 * 1 MiB..10 MiB. Anything missing or unparseable gives the 9 MB default.
 */
export function resolveMaxDocumentFileSizeBytes(raw: string | undefined): number {
  if (raw === undefined || !/^[0-9]{1,10}$/.test(raw.trim())) {
    return DEFAULT_MAX_DOCUMENT_FILE_SIZE_BYTES;
  }
  return Math.min(STORAGE_HARD_CAP_BYTES, Math.max(MIN_MAX_DOCUMENT_FILE_SIZE_BYTES, Number.parseInt(raw.trim(), 10)));
}

export const MAX_DOCUMENT_FILE_SIZE_BYTES = resolveMaxDocumentFileSizeBytes(process.env.NEXT_PUBLIC_DOCUMENT_MAX_UPLOAD_BYTES);

export const ALLOWED_DOCUMENT_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export type AllowedDocumentMimeType = (typeof ALLOWED_DOCUMENT_MIME_TYPES)[number];

const BYTES_PER_MB = 1024 * 1024;

/**
 * Size as shown to applicants: "MB" here means 1,048,576 bytes — what
 * Windows Explorer, macOS Finder and phone file managers display — so the
 * number an applicant sees for their file is comparable to the limit
 * (the default MAX_DOCUMENT_FILE_SIZE_BYTES is exactly 9 MB in these units).
 */
export function formatFileSizeMb(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  const rounded = mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10;
  return `${String(rounded).replace(".", ",")} MB`;
}

export const MAX_DOCUMENT_FILE_SIZE_LABEL = formatFileSizeMb(MAX_DOCUMENT_FILE_SIZE_BYTES);

/** "PDF, JPG oder PNG, höchstens 9 MB" — shown before a file is chosen. */
export const DOCUMENT_UPLOAD_REQUIREMENTS_TEXT = `Erlaubt: PDF, JPG oder PNG, höchstens ${MAX_DOCUMENT_FILE_SIZE_LABEL}.`;

/** Why a file was refused for its size, in the applicant's terms. */
export function oversizedFileMessage(actualBytes: number): string {
  return `Die Datei ist zu groß: Ihre Datei hat ${formatFileSizeMb(actualBytes)}, erlaubt sind höchstens ${MAX_DOCUMENT_FILE_SIZE_LABEL} (${MAX_DOCUMENT_FILE_SIZE_BYTES.toLocaleString("de-DE")} Bytes).`;
}

/**
 * How to make a file smaller without touching its content. Deliberately
 * generic and tool-agnostic; no specific product or website is
 * recommended.
 */
export const COMPRESSION_HELP_STEPS = [
  "PDF: Öffnen Sie die Datei in Ihrem PDF-Programm und speichern Sie sie mit der Option „Dateigröße reduzieren“ oder „Verkleinerte Größe“ erneut. Auf dem Mac geht das in „Vorschau“ über Ablage → Exportieren → Quarz-Filter „Dateigröße reduzieren“.",
  "Foto oder Scan: Scannen oder fotografieren Sie das Dokument mit einer geringeren Auflösung (etwa 150–200 dpi bzw. in den Kamera-Einstellungen „mittlere“ Qualität). Es muss alles gut lesbar bleiben.",
  "Mehrseitiges PDF: Laden Sie nur die Seiten hoch, die verlangt werden (z. B. Vorder- und Rückseite getrennt).",
  "Prüfen Sie nach dem Verkleinern, dass Text und Foto noch gut lesbar sind.",
] as const;

export const COMPRESSION_PRIVACY_WARNING =
  "Wichtig: Laden Sie Ausweis- oder Aufenthaltsdokumente nicht auf unbekannte Online-Seiten zum Verkleinern hoch. Dort liegen Ihre persönlichen Daten auf fremden Servern. Nutzen Sie dafür Programme auf Ihrem eigenen Gerät.";
