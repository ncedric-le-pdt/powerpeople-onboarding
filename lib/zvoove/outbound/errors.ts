// Closed, sanitized error-code vocabulary for the structured Zvoove
// export (Ticket T9.2) — mirrors lib/zvoove/errors.ts's own closed-union
// discipline, scoped to the export domain specifically. Never carries a
// message, a response body, or any value derived from applicant data —
// only this fixed set of machine-readable codes ever reaches the
// applicant_zvoove_export_attempts.error_code column.
export type ExportErrorCode =
  | "export_not_available"
  | "applicant_not_exportable"
  | "personalnummer_mismatch"
  | "personalnummer_mismatch_after_fallback"
  | "zvoove_identity_reconciliation_required"
  | "zvoove_read_failed"
  | "zvoove_link_reconciliation_failed"
  | "unsupported_resource_type"
  | "invalid_country_mapping"
  | "invalid_iban"
  | "zvoove_mapping_failed"
  | "zvoove_validation_failed"
  | "zvoove_write_failed"
  | "zvoove_verification_failed"
  | "document_reconciliation_incomplete"
  | "unexpected_error";

// Fixed, hardcoded vocabulary for applicant_zvoove_export_attempts.attempted_fields
// (Ticket T9.2) — a caller must only ever pass values FROM this list,
// never a value derived from applicant/request data. Never extend this
// by deriving strings from object keys at runtime.
export const EXPORT_FIELD_NAMES = [
  "birthDate",
  "birthPlace",
  "email",
  "iban",
  "workPermitDate",
  "birthCountryCode",
  "citizenshipCountryCode",
  "salutation",
  "gender",
  "maritalStatus",
  "address.phone1",
  "address.zipCode",
  "address.cityName",
  "address.countryCode",
  "address.streetAddress",
] as const;

export type ExportFieldName = (typeof EXPORT_FIELD_NAMES)[number];

// Per-document outcome summary attached to a `partial_success` result
// (Ticket T11) — safe to surface to Office (document TYPE only, never a
// filename, storage path, checksum, or raw Zvoove identifier).
export type DocumentExportIssue = {
  documentType: string;
  outcome: "failed" | "reconciliation_required";
};

// Settled per-document state after an export run — one entry per document
// the document phase actually looked at (attempted, or skipped because
// this exact version/target/route was already settled). Carries the
// document's own id (the applicant's own document, already visible to
// the Office user on the same page) so the UI can update each row from
// the action result. Never a filename, storage path, checksum or
// Zvoove identifier.
export type DocumentExportState = "exported" | "failed" | "reconciliation_required";

// Where in a document export a non-success outcome arose. Persisted per
// document-export row (applicant_zvoove_document_exports.failure_stage) so
// a stuck document can be diagnosed without logs. A fixed vocabulary —
// never derived from request data.
//   precheck        before any Zvoove call (stored bytes unusable)
//   contact_lookup  listing the candidate's Kontakte (candidate only)
//   contact_create  creating the Kontakt (candidate only)
//   file_listing    listing existing files before the upload
//   file_upload     the file upload request itself
//   file_readback   the upload answered, the content check did not confirm
export const DOCUMENT_FAILURE_STAGES = [
  "precheck",
  "contact_lookup",
  "contact_create",
  "file_listing",
  "file_upload",
  "file_readback",
] as const;
export type DocumentFailureStage = (typeof DOCUMENT_FAILURE_STAGES)[number];

export type DocumentExportStateEntry = {
  documentId: string;
  state: DocumentExportState;
};

// The single outcome shape every code path through the export
// orchestrator produces (Ticket T9.2, extended by T11) — computed once,
// then finalized exactly once. `finalizeFailed` is set only when the
// T9.1 finalize RPC call itself did not complete (a bookkeeping failure,
// never a signal to retry the business operation) — the business outcome
// above it is still the caller's honest best understanding of what
// actually happened to the Zvoove-side data.
//
// `partial_success`: the structured phase succeeded (or was already
// current), but at least one eligible document did not settle. For a
// `full` export it still moves the workflow to 'exported'
// (zvoove_export_finalize_attempt): the applicant/profile reached Zvoove,
// and document outcomes are tracked per document, independently.
export type ExportOutcome =
  | { status: "concurrent_export" }
  | { status: "claim_denied"; errorCode: ExportErrorCode }
  | { status: "success"; attemptedFields: ExportFieldName[]; documentStates?: DocumentExportStateEntry[]; finalizeFailed?: boolean }
  | { status: "already_current"; documentStates?: DocumentExportStateEntry[]; finalizeFailed?: boolean }
  | {
      status: "partial_success";
      attemptedFields: ExportFieldName[];
      documentIssues: DocumentExportIssue[];
      documentStates?: DocumentExportStateEntry[];
      finalizeFailed?: boolean;
    }
  | { status: "verification_failed"; attemptedFields: ExportFieldName[]; finalizeFailed?: boolean }
  | { status: "failed"; errorCode: ExportErrorCode; finalizeFailed?: boolean };
