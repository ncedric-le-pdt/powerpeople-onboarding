// The applicant-facing document upload limits, in ONE place. These are
// PowerPeople's own limits, enforced three times (browser, Server Action,
// prepare_document_upload + the storage bucket, both 10485760 bytes).
// They say nothing about what Zvoove accepts: no Zvoove upload-size limit
// is confirmed, and none is assumed anywhere in the code.
//
// Pure — safe to import from client components.

export const MAX_DOCUMENT_FILE_SIZE_BYTES = 10 * 1024 * 1024;

export const ALLOWED_DOCUMENT_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;
export type AllowedDocumentMimeType = (typeof ALLOWED_DOCUMENT_MIME_TYPES)[number];

const BYTES_PER_MB = 1024 * 1024;

/**
 * Size as shown to applicants: "MB" here means 1,048,576 bytes — what
 * Windows Explorer, macOS Finder and phone file managers display — so the
 * number an applicant sees for their file is comparable to the limit
 * (MAX_DOCUMENT_FILE_SIZE_BYTES = exactly 10 MB in these units).
 */
export function formatFileSizeMb(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  const rounded = mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10;
  return `${String(rounded).replace(".", ",")} MB`;
}

export const MAX_DOCUMENT_FILE_SIZE_LABEL = formatFileSizeMb(MAX_DOCUMENT_FILE_SIZE_BYTES);

/** "PDF, JPG oder PNG, höchstens 10 MB" — shown before a file is chosen. */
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
