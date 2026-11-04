import { RECEIPT_KONTAKT_TYPE } from "./document-routing";

// Gate for exporting the Einreichungsnachweis to Zvoove as document type PE / topic PE.
//
// The PE classification is the INTENDED mapping (business requirement). It has not been verified
// against the real tenant, and this code base is not allowed to guess: the real export stays OFF
// until the evidence below exists and a deliberate code change flips the constant. Two independent
// switches must both be on, so neither an environment typo nor a half-finished verification can
// start sending applicant data into Zvoove:
//
//   1. the verification constants in this file (code, reviewed, evidence recorded in the PR), and
//   2. ZVOOVE_RECEIPT_EXPORT_ENABLED=true in the environment (operations, can switch it off again
//      without a deploy).
//
// Remaining verification (needs the live tenant; nothing here calls it):
//   CANDIDATE (Kontakt based)
//     a. The tenant defines Kontakt type "PE" (a historical candidate with a PE Kontakt, or the
//        tenant's Kontakt-type configuration, like the evidence behind AE / IS / GB).
//     b. Creating a Kontakt with contactTypeId = subject = "PE" is accepted (no HTTP 400) with the
//        operator configured in ZVOOVE_CONTACT_OPERATOR_ID, and a PDF upload to it is read back
//        byte-identical (the adapter's existing read-back check).
//   EMPLOYEE (no Kontakt concept)
//     c. The employee file upload endpoint carries no document type or topic at all, so "PE / PE"
//        cannot be expressed for an employee-resolved applicant. How an employee-resolved applicant's
//        receipt must be filed (a document group, a different endpoint, or not at all) is a
//        business/tenant decision. Until then employee export is refused regardless of the flag.
export const PE_CANDIDATE_MAPPING_VERIFIED: boolean = false;
export const PE_EMPLOYEE_HANDLING_VERIFIED: boolean = false;

export const RECEIPT_DOCUMENT_ROUTE = RECEIPT_KONTAKT_TYPE;

export function isReceiptExportEnabled(resourceType: "candidate" | "employee" | null): boolean {
  if (process.env.ZVOOVE_RECEIPT_EXPORT_ENABLED !== "true") return false;
  if (resourceType === "candidate") return PE_CANDIDATE_MAPPING_VERIFIED;
  if (resourceType === "employee") return PE_EMPLOYEE_HANDLING_VERIFIED;
  return false;
}

// Why the receipt export is (not) possible for a target, for the Office display. Same inputs as
// isReceiptExportEnabled; returns a reason instead of a boolean. Never opens anything.
export type ReceiptGateStatus = "open" | "not_activated" | "employee_destination_missing" | "unknown_target";

export function describeReceiptGate(resourceType: "candidate" | "employee" | null): ReceiptGateStatus {
  if (resourceType === null) return "unknown_target";
  if (resourceType === "employee" && !PE_EMPLOYEE_HANDLING_VERIFIED) return "employee_destination_missing";
  return isReceiptExportEnabled(resourceType) ? "open" : "not_activated";
}
