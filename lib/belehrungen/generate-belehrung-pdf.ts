import "server-only";
import { readFileSync } from "fs";
import { createHash } from "crypto";
import { PDFDocument } from "pdf-lib";
import {
  BelehrungGenerationError,
  type GenerateBelehrungPdfInput,
  type GenerateBelehrungPdfResult,
} from "@/lib/belehrungen/types";
import { findBelehrungTemplate, resolveTemplateSourcePath, type BelehrungTemplate } from "@/lib/belehrungen/templates";
import { applyFieldsToPage, type FieldSpec } from "@/lib/belehrungen/pdf/content-stream-surgery";

// Generation-only. This module never touches the database, Storage, or
// email — see Ticket 1 (schema) and the later delivery/upload tickets
// for those. Its only job: given validated applicant input and a
// pinned template version, produce the exact personalized PDF bytes in
// memory, refusing rather than guessing whenever the source template
// doesn't match what lib/belehrungen/templates.ts expects down to the
// byte. See lib/belehrungen/pdf/content-stream-surgery.ts for the
// actual content-stream editing and its own fail-closed rationale.

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M}\p{Zs}'’.-]{0,99}$/u;

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** YYYY-MM-DD -> DD.MM.YYYY via deterministic string splitting, matching lib/applicants/review-service.ts's display convention. No Date object, no timezone involved. */
function toGermanDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-");
  return `${day}.${month}.${year}`;
}

function assertValidInput(input: GenerateBelehrungPdfInput): void {
  if (input.type !== "sicherheitsbelehrung" && input.type !== "folgebelehrung") {
    throw new BelehrungGenerationError("unsupported_type", `unsupported Belehrung type: ${String(input.type)}`);
  }
  if (typeof input.templateVersion !== "string" || input.templateVersion.trim() === "") {
    throw new BelehrungGenerationError("invalid_input", "templateVersion must be a non-empty string");
  }
  if (!NAME_PATTERN.test(input.firstName ?? "")) {
    throw new BelehrungGenerationError("invalid_input", "firstName is empty or contains unsupported characters");
  }
  if (!NAME_PATTERN.test(input.lastName ?? "")) {
    throw new BelehrungGenerationError("invalid_input", "lastName is empty or contains unsupported characters");
  }
  if (typeof input.instructionDate !== "string" || !ISO_DATE_PATTERN.test(input.instructionDate)) {
    throw new BelehrungGenerationError("invalid_input", "instructionDate must be a YYYY-MM-DD string");
  }
  const [y, m, d] = input.instructionDate.split("-").map(Number);
  const asDate = new Date(Date.UTC(y, m - 1, d));
  const isRealCalendarDate =
    asDate.getUTCFullYear() === y && asDate.getUTCMonth() === m - 1 && asDate.getUTCDate() === d;
  if (!isRealCalendarDate) {
    throw new BelehrungGenerationError("invalid_input", "instructionDate is not a real calendar date");
  }
  if (input.location !== undefined && typeof input.location !== "string") {
    throw new BelehrungGenerationError("invalid_input", "location, when provided, must be a string");
  }
  // V1 scope: location is accepted for future use but never rendered — see templates.ts's
  // "Ort, Datum" field comment. No validation beyond type-checking is needed for an unused value.
}

function assertSourceIntegrity(template: BelehrungTemplate, sourceBytes: Buffer): void {
  const actualSha256 = sha256Hex(sourceBytes);
  if (actualSha256 !== template.expectedSha256) {
    throw new BelehrungGenerationError(
      "source_hash_mismatch",
      `source PDF SHA-256 mismatch for ${template.type} ${template.templateVersion} — this is not the verified template, refusing to generate`,
    );
  }
}

function assertStructuralIntegrity(template: BelehrungTemplate, pdfDoc: PDFDocument): void {
  if (pdfDoc.getPageCount() !== template.expectedPageCount) {
    throw new BelehrungGenerationError(
      "unexpected_page_count",
      `expected ${template.expectedPageCount} pages for ${template.type} ${template.templateVersion}, found ${pdfDoc.getPageCount()}`,
    );
  }
  const page = pdfDoc.getPages()[template.pageIndex];
  const { width, height } = page.getSize();
  if (width !== template.expectedPageSize.width || height !== template.expectedPageSize.height) {
    throw new BelehrungGenerationError(
      "unexpected_page_dimensions",
      `unexpected page dimensions for ${template.type} ${template.templateVersion}`,
    );
  }
  if (page.getRotation().angle !== template.expectedPageRotation) {
    throw new BelehrungGenerationError(
      "unexpected_page_rotation",
      `unexpected page rotation for ${template.type} ${template.templateVersion}`,
    );
  }
}

function resolveFieldSpecs(template: BelehrungTemplate, input: GenerateBelehrungPdfInput): FieldSpec[] {
  const newDateText = toGermanDate(input.instructionDate);
  const sourceValues: Record<"firstName" | "lastName" | "fullName", string> = {
    firstName: input.firstName,
    lastName: input.lastName,
    fullName: `${input.firstName} ${input.lastName}`,
  };
  return template.fields.map((field) => {
    if (field.kind === "date-removal") {
      return {
        kind: "date-removal",
        expectedBlockText: field.expectedBlockText,
        expectedOrigin: field.expectedOrigin,
        oldDateText: field.oldDateText,
        newDateText,
        insertion: field.insertion,
      };
    }
    return {
      kind: "static-insertion",
      expectedAnchorText: field.expectedAnchorText,
      expectedOrigin: field.expectedOrigin,
      insertion: field.insertion,
      text: sourceValues[field.source],
    };
  });
}

/**
 * Independent, post-edit defense-in-depth check: re-decodes every
 * block on the edited page (fresh, from the just-produced content
 * stream text) and refuses to return output if the old baked date is
 * still present anywhere on that page. This is deliberately decoupled
 * from the removal bookkeeping in content-stream-surgery.ts — it would
 * catch a bug there, not just confirm one field's own removal
 * succeeded. Each entry in `dateRemovalResults` already carries its
 * own field's `oldDateText` alongside its own edited block's decoded
 * text (see applyFieldsToPage's own doc comment) — this loop never
 * re-pairs them by position against a separately-ordered list, so it
 * can't silently mismatch one field's expected old value against a
 * different field's edited block.
 */
function assertOldDateFullyRemoved(
  template: BelehrungTemplate,
  dateRemovalResults: { oldDateText: string; decoded: string }[],
): void {
  const oldDateFieldCount = template.fields.filter((f) => f.kind === "date-removal").length;
  if (dateRemovalResults.length !== oldDateFieldCount) {
    throw new BelehrungGenerationError(
      "output_integrity_check_failed",
      `expected ${oldDateFieldCount} date-removal edits for ${template.type} ${template.templateVersion}, got ${dateRemovalResults.length}`,
    );
  }
  for (const { oldDateText, decoded } of dateRemovalResults) {
    if (decoded.includes(oldDateText)) {
      throw new BelehrungGenerationError(
        "output_integrity_check_failed",
        `old baked date is still present after edit for ${template.type} ${template.templateVersion} — refusing to return output`,
      );
    }
  }
}

export async function generateBelehrungPdf(input: GenerateBelehrungPdfInput): Promise<GenerateBelehrungPdfResult> {
  assertValidInput(input);

  const template = findBelehrungTemplate(input.type, input.templateVersion);
  if (!template) {
    throw new BelehrungGenerationError(
      "unsupported_template_version",
      `no registered template for ${input.type} ${input.templateVersion}`,
    );
  }

  const sourceBytes = readFileSync(resolveTemplateSourcePath(template));
  assertSourceIntegrity(template, sourceBytes);

  const pdfDoc = await PDFDocument.load(sourceBytes);
  assertStructuralIntegrity(template, pdfDoc);

  const page = pdfDoc.getPages()[template.pageIndex];
  const fieldSpecs = resolveFieldSpecs(template, input);
  const { dateRemovalResults } = await applyFieldsToPage(pdfDoc, page, fieldSpecs);
  assertOldDateFullyRemoved(template, dateRemovalResults);

  // pdf-lib writes a fresh /ModDate on every .save() call, so pdfBytes
  // (and therefore sha256) differ between two calls with byte-for-byte
  // identical input — confirmed directly (two saves of the same
  // unedited source, one second apart, produced different hashes).
  // sha256 below is an artifact hash of *this specific generation*, not
  // a content-addressable identifier — do not use it to deduplicate or
  // compare separate generations for the same applicant/input.
  const outBytes = Buffer.from(await pdfDoc.save());
  return {
    type: template.type,
    templateVersion: template.templateVersion,
    pdfBytes: outBytes,
    sha256: sha256Hex(outBytes),
    generatedAt: new Date(),
  };
}
