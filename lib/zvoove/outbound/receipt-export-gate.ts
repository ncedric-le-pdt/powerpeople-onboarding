import { RECEIPT_KONTAKT_TYPE } from "./document-routing";

// The Einreichungsnachweis is exported to Zvoove as a PE Kontakt (type PE, subject PE) attached to the
// original zvoove candidate, as a step of the normal document-export phase. The Kontakt lookup, creation
// and PDF attachment are the same candidate adapter code AE / IS / GB use; the only thing decided here is
// whether that step may touch Zvoove at all.
//
// One operations switch, off by default: ZVOOVE_RECEIPT_EXPORT_ENABLED=true in the environment. Deploying
// this code with the variable unset sends nothing, and setting it back to anything else stops the step
// again without a deploy. There is no per-target restriction: an employee-resolved applicant (a candidate
// that has since been converted) uses the same PE Kontakt of the original candidate, never the employee
// file endpoint.
export const RECEIPT_DOCUMENT_ROUTE = RECEIPT_KONTAKT_TYPE;

export function isReceiptExportEnabled(resourceType: "candidate" | "employee" | null): boolean {
  return process.env.ZVOOVE_RECEIPT_EXPORT_ENABLED === "true" && resourceType !== null;
}

// Why the receipt export is (not) possible for a target, for the Office display. Never opens anything.
export type ReceiptGateStatus = "open" | "not_activated" | "unknown_target";

export function describeReceiptGate(resourceType: "candidate" | "employee" | null): ReceiptGateStatus {
  if (resourceType === null) return "unknown_target";
  return isReceiptExportEnabled(resourceType) ? "open" : "not_activated";
}
