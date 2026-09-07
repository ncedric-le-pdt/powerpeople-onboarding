import "server-only";

export type BelehrungType = "sicherheitsbelehrung" | "folgebelehrung";

export type GenerateBelehrungPdfInput = {
  type: BelehrungType;
  templateVersion: string;
  firstName: string;
  lastName: string;
  /** YYYY-MM-DD, matching applicant_belehrungen.instruction_date's storage format. */
  instructionDate: string;
  /** V1 default: omitted. Never inferred from a branch — see lib/belehrungen/templates.ts. */
  location?: string;
};

export type GenerateBelehrungPdfResult = {
  type: BelehrungType;
  templateVersion: string;
  pdfBytes: Buffer;
  /**
   * SHA-256 of pdfBytes, hex-encoded — for the later storage ticket's
   * integrity record, not computed here. An artifact hash of this one
   * generation, not a content-addressable identifier: pdf-lib embeds a
   * fresh modification timestamp on every save, so identical input
   * generated twice yields two different hashes.
   */
  sha256: string;
  generatedAt: Date;
};

export type BelehrungGenerationFailureReason =
  | "invalid_input"
  | "unsupported_type"
  | "unsupported_template_version"
  | "source_hash_mismatch"
  | "unexpected_page_count"
  | "unexpected_page_dimensions"
  | "unexpected_page_rotation"
  | "unexpected_content_stream_structure"
  | "expected_text_not_found"
  | "output_integrity_check_failed";

/**
 * Every failure path in this module throws this — never a bare Error —
 * so callers (and tests) can branch on `reason` instead of matching
 * message text. `message` must never include applicant-identifying
 * input (name, location); it describes the template/version/structural
 * failure only. See lib/belehrungen/generate-belehrung-pdf.ts's own
 * comment for the fail-closed rationale.
 */
export class BelehrungGenerationError extends Error {
  readonly reason: BelehrungGenerationFailureReason;

  constructor(reason: BelehrungGenerationFailureReason, message: string) {
    super(message);
    this.name = "BelehrungGenerationError";
    this.reason = reason;
  }
}
