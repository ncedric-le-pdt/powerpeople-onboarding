// BEL-P9: uploading the finalized Belehrungsnachweis PDF to the employee's zvoove file store (Personalakte).
// zvoove has no DELETE and no idempotency key for files, so an upload cannot be taken back. One operations
// switch, OFF by default: BELEHRUNGEN_PE_EXPORT_ENABLED=true. Independent of the OSH export gate
// (BELEHRUNGEN_OSH_EXPORT_ENABLED) and of the Einreichungsnachweis gate (ZVOOVE_RECEIPT_EXPORT_ENABLED).
//
// The switch alone is not enough: the job additionally needs the audited policy (go-live cutoff AND an
// approved destination category, see pe-export-rpc.ts). Without either it uploads nothing.
export function isBelehrungPeExportEnabled(): boolean {
  return process.env.BELEHRUNGEN_PE_EXPORT_ENABLED === "true";
}

/** zvoove Dokumentenart code (ckuerzel): same shape the database accepts. */
export const PE_CATEGORY_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;

/**
 * Verified from the OpenAPI document (both revisions): the documented employee upload
 * `POST /temp-staffing-de/v1/employees/{id}/files` takes File, Description, DocumentCategoryId, CreatedAt,
 * ValidFrom, ValidTo and Operator. It has NO ContactId (or any other way to name an existing Kontakt) and NO
 * Kontakt type: every upload creates its own contact, and the only classification input is DocumentCategoryId
 * (a Dokumentenart, NOT a Kontakt type code such as PE or SI; the two code spaces must never be mixed up).
 * The candidate-side upload that does take a ContactId answers 404 once the person is an employee. So attaching
 * to the existing PE Kontakt is not supported by any documented endpoint, and no code path may pretend it is:
 * this constant exists so the request builder and its test pin that fact.
 */
export const EMPLOYEE_UPLOAD_CAN_TARGET_EXISTING_KONTAKT = false;

/** The only multipart fields the PE upload may send (all documented). ValidFrom/ValidTo are deliberately not sent. */
export const PE_UPLOAD_FIELD_NAMES = ["DocumentCategoryId", "Description", "CreatedAt"] as const;
