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
