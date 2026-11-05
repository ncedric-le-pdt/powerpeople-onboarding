import { RECEIPT_KONTAKT_TYPE } from "./document-routing";

// Gate for exporting the Einreichungsnachweis to Zvoove as document type PE / topic PE. The receipt
// is processed by the normal document-export phase (document-export-service.ts); this file only
// decides whether that step may touch Zvoove.
//
// What is known about the PE classification, kept apart on purpose:
//
//   OBSERVED   The tenant has Kontakte of type "PE" (production GET evidence reported by the project
//              owner). That proves the type code exists. It does NOT prove that creating one with our
//              request is accepted.
//   UPLOAD     Uploading a file to an existing Kontakt is the contract already in production for
//              AE / IS / GB (same endpoint, same read-back check); the receipt reuses it unchanged.
//   CREATE     Creating a NEW PE Kontakt (contactTypeId = subject = "PE" with the operator from
//              ZVOOVE_CONTACT_OPERATOR_ID) has not been exercised. Until PE_KONTAKT_CREATE_VERIFIED is
//              flipped by a reviewed commit that records the evidence, the receipt may only be
//              uploaded to a PE Kontakt that already exists; it never creates one.
//   EMPLOYEE   The employee file endpoint carries no document type or topic, so "PE / PE" cannot be
//              expressed. Filing a receipt there would make it an ordinary, unclassified employee
//              file; that is a business decision and stays refused until it is made.
//
// Two independent switches must both be on, so neither an environment typo nor a half-finished
// verification can start sending applicant data into Zvoove:
//
//   1. the evidence constants in this file (code, reviewed), and
//   2. ZVOOVE_RECEIPT_EXPORT_ENABLED=true in the environment (operations, can switch it off again
//      without a deploy).
export const PE_KONTAKT_TYPE_OBSERVED: boolean = true;
export const PE_KONTAKT_CREATE_VERIFIED: boolean = false;
export const PE_EMPLOYEE_HANDLING_VERIFIED: boolean = false;

export const RECEIPT_DOCUMENT_ROUTE = RECEIPT_KONTAKT_TYPE;

// Whether the receipt step may create a PE Kontakt that does not exist yet (candidate path).
export function isReceiptKontaktCreationAllowed(): boolean {
  return PE_KONTAKT_CREATE_VERIFIED;
}

export function isReceiptExportEnabled(resourceType: "candidate" | "employee" | null): boolean {
  if (process.env.ZVOOVE_RECEIPT_EXPORT_ENABLED !== "true") return false;
  if (resourceType === "candidate") return PE_KONTAKT_TYPE_OBSERVED;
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
