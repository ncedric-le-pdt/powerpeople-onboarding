import { RECEIPT_KONTAKT_TYPE } from "./document-routing";

// Gate for exporting the Einreichungsnachweis to Zvoove as document type PE / topic PE. The receipt
// is processed by the normal document-export phase (document-export-service.ts); this file only
// decides whether that step may touch Zvoove.
//
// What is known about the PE classification, kept apart on purpose:
//
//   OBSERVED   The tenant has Kontakte of type "PE" (production GET evidence reported by the project
//              owner). That proves the type code exists; no constant gates on it.
//   UPLOAD     Uploading the receipt into an EXISTING PE Kontakt. The adapter is type-agnostic and
//              the unit tests mock Zvoove, so they prove our request shape, not how this tenant treats
//              a PE Kontakt (it may, for example, not accept file attachments). The same endpoint is in
//              production for AE / IS / GB, which makes success likely but is not PE evidence.
//              PE_KONTAKT_UPLOAD_VERIFIED flips after one controlled upload of a harmless PDF into the
//              existing PE Kontakt of a named test candidate reads back byte-identical.
//   CREATE     Creating a NEW PE Kontakt (contactTypeId = subject = "PE" with the operator from
//              ZVOOVE_CONTACT_OPERATOR_ID) has not been exercised. Until PE_KONTAKT_CREATE_VERIFIED is
//              flipped, the receipt is only uploaded into a PE Kontakt that already exists and never
//              creates one.
//   EMPLOYEE   The employee file endpoint carries no document type or topic, so "PE / PE" cannot be
//              expressed. The business has approved filing the receipt there as an ordinary PDF
//              employee file, distinguishable only by its controlled file name (no PE classification
//              is claimed or sent). The route "PE" in the audit row is only our internal idempotency
//              label. The endpoint is the one every employee document uses; it has not yet been
//              exercised live, which is why the environment switch below stays off until a first
//              controlled employee transfer has been checked.
//
// Two independent switches must both be on, so neither an environment typo nor a half-finished
// verification can start sending applicant data into Zvoove:
//
//   1. the evidence / approval constants in this file (code, reviewed), and
//   2. ZVOOVE_RECEIPT_EXPORT_ENABLED=true in the environment (operations, can switch it off again
//      without a deploy).
export const PE_KONTAKT_UPLOAD_VERIFIED: boolean = false;
export const PE_KONTAKT_CREATE_VERIFIED: boolean = false;
export const EMPLOYEE_ORDINARY_FILE_APPROVED: boolean = true;

export const RECEIPT_DOCUMENT_ROUTE = RECEIPT_KONTAKT_TYPE;

export type PeEvidence = { upload: boolean; create: boolean; employee: boolean };
const CURRENT_EVIDENCE: PeEvidence = {
  upload: PE_KONTAKT_UPLOAD_VERIFIED,
  create: PE_KONTAKT_CREATE_VERIFIED,
  employee: EMPLOYEE_ORDINARY_FILE_APPROVED,
};

// Whether the receipt step may create a PE Kontakt that does not exist yet (candidate path).
export function isReceiptKontaktCreationAllowed(evidence: PeEvidence = CURRENT_EVIDENCE): boolean {
  return evidence.create;
}

export function isReceiptExportEnabled(resourceType: "candidate" | "employee" | null, evidence: PeEvidence = CURRENT_EVIDENCE): boolean {
  if (process.env.ZVOOVE_RECEIPT_EXPORT_ENABLED !== "true") return false;
  if (resourceType === "candidate") return evidence.upload;
  if (resourceType === "employee") return evidence.employee;
  return false;
}

// Test-mode guard: a controlled first transfer without opening receipts for everyone.
//
//   ZVOOVE_RECEIPT_EXPORT_TEST_MODE        restricts receipts to an allowlist. Anything except an unset /
//                                          empty value or exactly "false" counts as ON (whitespace included), so a typo
//                                          ("TRUE", "1", " true") restricts instead of widening.
//   ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS  comma-separated zvoove EMPLOYEE resource ids, digits only
//                                          (e.g. "400000009,400000010"). A non-empty value also turns the
//                                          restriction on by itself, so setting the list without the mode
//                                          cannot open anything wider.
//
// While restricted, a receipt may be written only when ALL hold: the global gate is open, the target is an
// employee, the allowlist parses (any empty or malformed entry, or no list at all, blocks every receipt) and
// contains the exact resource id the identity resolution produced for this export claim. Candidates are never
// allowed in test mode; Personalnummer values and candidate ids are never compared. The check is an extra
// restriction only: it runs inside the export step, after the claim and identity verification, and cannot
// make anything pass that those did not.
const RESOURCE_ID = /^[1-9][0-9]{0,14}$/;

export function isReceiptTestModeActive(): boolean {
  const mode = process.env.ZVOOVE_RECEIPT_EXPORT_TEST_MODE ?? "";
  const listSet = (process.env.ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS ?? "").length > 0;
  return (mode !== "" && mode !== "false") || listSet;
}

// null = fail closed (missing, empty or malformed).
export function parseReceiptResourceAllowlist(raw: string | undefined): ReadonlySet<string> | null {
  if (raw === undefined || raw.trim() === "") return null;
  const entries = raw.split(",").map((entry) => entry.trim());
  if (!entries.every((entry) => RESOURCE_ID.test(entry))) return null;
  return new Set(entries);
}

// Whether a receipt may be written to this exact target now. Call immediately before any write.
export function isReceiptWriteAllowed(resourceType: "candidate" | "employee", resourceId: string, evidence: PeEvidence = CURRENT_EVIDENCE): boolean {
  if (!isReceiptExportEnabled(resourceType, evidence)) return false;
  if (!isReceiptTestModeActive()) return true;
  if (resourceType !== "employee") return false;
  const allowed = parseReceiptResourceAllowlist(process.env.ZVOOVE_RECEIPT_EXPORT_ONLY_RESOURCE_IDS);
  return allowed !== null && RESOURCE_ID.test(resourceId) && allowed.has(resourceId);
}

// Why the receipt export is (not) possible for a target, for the Office display. Same inputs as
// isReceiptExportEnabled; returns a reason instead of a boolean. Never opens anything.
export type ReceiptGateStatus = "open" | "existing_kontakt_only" | "not_activated" | "employee_destination_missing" | "test_mode" | "unknown_target";

export function describeReceiptGate(resourceType: "candidate" | "employee" | null, evidence: PeEvidence = CURRENT_EVIDENCE): ReceiptGateStatus {
  if (resourceType === null) return "unknown_target";
  if (resourceType === "employee" && !evidence.employee) return "employee_destination_missing";
  if (!isReceiptExportEnabled(resourceType, evidence)) return "not_activated";
  // The Office page does not know the zvoove id, so it cannot evaluate the allowlist; the export step does.
  if (isReceiptTestModeActive()) return resourceType === "employee" ? "test_mode" : "not_activated";
  return resourceType === "candidate" && !evidence.create ? "existing_kontakt_only" : "open";
}
