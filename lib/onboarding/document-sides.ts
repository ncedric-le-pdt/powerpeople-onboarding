// Front / back identification for the permit documents (Aufenthaltstitel,
// Arbeitserlaubnis). Pure — safe to import from client components.
//
// The database already allows two files per requirement for these two
// types; applicant_documents.side says which side a file is. A file
// without a side (every file uploaded before sides existed) is simply
// unlabeled and keeps working.

export type DocumentSide = "front" | "back";

export const DOCUMENT_SIDES: readonly DocumentSide[] = ["front", "back"];

const SIDED_DOCUMENT_TYPES = new Set(["residence_permit", "work_permit"]);

export function isSidedDocumentType(documentType: string): boolean {
  return SIDED_DOCUMENT_TYPES.has(documentType);
}

export function isDocumentSide(value: unknown): value is DocumentSide {
  return value === "front" || value === "back";
}

export function toDocumentSide(value: unknown): DocumentSide | null {
  return isDocumentSide(value) ? value : null;
}

export const DOCUMENT_SIDE_LABEL: Record<DocumentSide, string> = {
  front: "Vorderseite",
  back: "Rückseite",
};

/**
 * Staff-facing wording (Office, Lohn, Exportverlauf, ZIP download). The
 * applicant-facing label above is unchanged; staff see the shorter
 * "Vorseite" so a row reads "Aufenthaltstitel – Vorseite".
 */
export const STAFF_DOCUMENT_SIDE_LABEL: Record<DocumentSide, string> = {
  front: "Vorseite",
  back: "Rückseite",
};

/** "Aufenthaltstitel – Vorseite"; the plain label when the file has no side. */
export function staffDocumentLabel(typeLabel: string, side: DocumentSide | null | undefined): string {
  return side ? `${typeLabel} – ${STAFF_DOCUMENT_SIDE_LABEL[side]}` : typeLabel;
}

/** Label of a front + back pair that was sent to Zvoove as one PDF. */
export function staffCombinedDocumentLabel(typeLabel: string): string {
  return `${typeLabel} – ${STAFF_DOCUMENT_SIDE_LABEL.front} + ${STAFF_DOCUMENT_SIDE_LABEL.back}`;
}

// ASCII-only so the name survives every multipart/Content-Disposition
// encoding on the way to Zvoove ("Rückseite" is shown as Rueckseite).
const FILENAME_SIDE: Record<DocumentSide, string> = {
  front: "Vorseite",
  back: "Rueckseite",
};

const FILENAME_TYPE: Record<string, string> = {
  residence_permit: "Aufenthaltstitel",
  work_permit: "Arbeitserlaubnis",
};

/**
 * "Aufenthaltstitel.pdf" / "Arbeitserlaubnis.pdf" — the name of the single
 * PDF that combines Vorseite and Rückseite. Null for any type without sides.
 */
export function combinedExportFilename(documentType: string): string | null {
  const typeName = FILENAME_TYPE[documentType];
  return typeName ? `${typeName}.pdf` : null;
}

const FILENAME_EXTENSION: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

/**
 * The file name PowerPeople gives a permit document when it is sent to
 * Zvoove — descriptive and controlled, instead of whatever the applicant's
 * scanner called the file (which can contain personal data). Returns null
 * for every other document type: those keep the original file name, as
 * before.
 *
 *   Aufenthaltstitel-Vorseite.pdf / Aufenthaltstitel-Rueckseite.jpg
 *   Aufenthaltstitel-1a2b3c4d.pdf   (an older file without a side; the
 *                                    short id keeps two such files apart)
 *
 * The name is not part of any idempotency key (that is the SHA-256 of the
 * bytes), so renaming never causes a re-upload.
 */
export function controlledExportFilename(input: {
  documentType: string;
  side: DocumentSide | null;
  mimeType: string;
  documentId: string;
}): string | null {
  const typeName = FILENAME_TYPE[input.documentType];
  const extension = FILENAME_EXTENSION[input.mimeType];
  if (!typeName || !extension) {
    return null;
  }
  const suffix = input.side ? FILENAME_SIDE[input.side] : input.documentId.replace(/-/g, "").slice(0, 8);
  return `${typeName}-${suffix}.${extension}`;
}
