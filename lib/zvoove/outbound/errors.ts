// Closed, sanitized error-code vocabulary for the structured Zvoove
// export (Ticket T9.2) — mirrors lib/zvoove/errors.ts's own closed-union
// discipline, scoped to the export domain specifically. Never carries a
// message, a response body, or any value derived from applicant data —
// only this fixed set of machine-readable codes ever reaches the
// applicant_zvoove_export_attempts.error_code column.
export type ExportErrorCode =
  | "export_not_available"
  | "applicant_not_exportable"
  | "required_documents_not_verified"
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
  // Ticket P1-A3: the Sozialversicherungsnummer was not written because
  // Zvoove holds (or may hold) insurance entries that a social-insurance
  // PUT could replace. Nothing was written by the social-insurance phase.
  | "zvoove_social_insurance_update_blocked"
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
  "gender",
  "maritalStatus",
  "address.phone1",
  "address.zipCode",
  "address.cityName",
  "address.countryCode",
  "address.streetAddress",
  "socialSecurityNumber",
] as const;

export type ExportFieldName = (typeof EXPORT_FIELD_NAMES)[number];

// Per-document outcome summary attached to a `partial_success` result
// (Ticket T11) — safe to surface to Office (document TYPE only, never a
// filename, storage path, checksum, or raw Zvoove identifier).
export type DocumentExportIssue = {
  documentType: string;
  outcome: "failed" | "reconciliation_required";
};

// The single outcome shape every code path through the export
// orchestrator produces (Ticket T9.2, extended by T11) — computed once,
// then finalized exactly once. `finalizeFailed` is set only when the
// T9.1 finalize RPC call itself did not complete (a bookkeeping failure,
// never a signal to retry the business operation) — the business outcome
// above it is still the caller's honest best understanding of what
// actually happened to the Zvoove-side data.
//
// `partial_success` (T11): the structured phase succeeded (or was
// already current), but at least one eligible document did not. Never
// produced by a `success`/`already_current` finalize status (see
// zvoove_export_finalize_attempt) — so it can never move the workflow to
// 'exported'.
export type ExportOutcome =
  | { status: "concurrent_export" }
  | { status: "claim_denied"; errorCode: ExportErrorCode }
  | { status: "success"; attemptedFields: ExportFieldName[]; finalizeFailed?: boolean }
  | { status: "already_current"; finalizeFailed?: boolean }
  | { status: "partial_success"; attemptedFields: ExportFieldName[]; documentIssues: DocumentExportIssue[]; finalizeFailed?: boolean }
  | { status: "verification_failed"; attemptedFields: ExportFieldName[]; finalizeFailed?: boolean }
  | { status: "failed"; errorCode: ExportErrorCode; finalizeFailed?: boolean };
