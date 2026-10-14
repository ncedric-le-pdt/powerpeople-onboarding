import { formatBerlinDate } from "./format";

// Row shapes of office_get_submission_receipt / lohn_get_submission_receipt and their mapping to
// what the UI may see. storage_path and the PDF checksum never reach a component: they are split
// off into StoredReceiptRef, which only server code (download route, Zvoove export) receives.

export type ReceiptState = "not_available" | "pending" | "generating" | "failed" | "finalized";

export type ReceiptExportState = "not_exported" | "exported" | "failed" | "reconciliation_required";

export type SubmissionReceiptView = {
  state: ReceiptState;
  receiptId: string | null;
  submittedAt: string | null;
  evidenceLevel: "confirmed" | "legacy_unconfirmed" | null;
  formVersion: string | null;
  generatorVersion: string | null;
  finalizedAt: string | null;
  byteSize: number | null;
  attemptCount: number;
  failureCode: string | null;
  /** A 'generating' attempt whose lease ran out (interrupted) - eligible for a manual retry. */
  leaseExpired: boolean;
  /** Zvoove transfer state of the receipt (Office only; Lohn rows never carry it). */
  exportState: ReceiptExportState;
};

export type StoredReceiptRef = {
  receiptId: string;
  applicantId: string;
  storagePath: string;
  pdfSha256: string;
  byteSize: number;
  submittedAt: string;
};

export type ReceiptRow = {
  state: string;
  receipt_id: string | null;
  submission_id: string | null;
  submitted_at: string | null;
  evidence_level: string | null;
  form_version: string | null;
  generator_version: string | null;
  finalized_at: string | null;
  byte_size: number | null;
  pdf_sha256: string | null;
  storage_path: string | null;
  attempt_count: number;
  failure_code: string | null;
  lease_expired: boolean;
  export_state?: string | null;
};

const STATES = new Set<string>(["not_available", "pending", "generating", "failed", "finalized"]);
const EXPORT_STATES = new Set<string>(["not_exported", "exported", "failed", "reconciliation_required"]);

export function mapReceiptRow(row: ReceiptRow): SubmissionReceiptView | null {
  if (!STATES.has(row.state)) return null;
  const exportState = row.export_state && EXPORT_STATES.has(row.export_state) ? row.export_state : "not_exported";
  return {
    state: row.state as ReceiptState,
    receiptId: row.receipt_id,
    submittedAt: row.submitted_at,
    evidenceLevel:
      row.evidence_level === "confirmed" || row.evidence_level === "legacy_unconfirmed" ? row.evidence_level : null,
    formVersion: row.form_version,
    generatorVersion: row.generator_version,
    finalizedAt: row.finalized_at,
    byteSize: row.byte_size,
    attemptCount: row.attempt_count,
    failureCode: row.failure_code,
    leaseExpired: row.lease_expired,
    exportState: exportState as ReceiptExportState,
  };
}

/** Only a finalized receipt has a stored object; anything else yields null. */
export function toStoredRef(applicantId: string, row: ReceiptRow): StoredReceiptRef | null {
  if (
    row.state !== "finalized" ||
    !row.receipt_id ||
    !row.storage_path ||
    !row.pdf_sha256 ||
    typeof row.byte_size !== "number" ||
    !row.submitted_at
  ) {
    return null;
  }
  return {
    receiptId: row.receipt_id,
    applicantId,
    storagePath: row.storage_path,
    pdfSha256: row.pdf_sha256,
    byteSize: row.byte_size,
    submittedAt: row.submitted_at,
  };
}

/**
 * Controlled file name: the same for download and for Zvoove, never derived from applicant input.
 * The date is the Berlin calendar date of the submission.
 */
export function receiptFilename(submittedAt: string): string {
  const berlinDate = formatBerlinDate(submittedAt); // dd.MM.yyyy
  const [day, month, year] = berlinDate.split(".");
  return `Einreichungsnachweis_${year}-${month}-${day}.pdf`;
}
