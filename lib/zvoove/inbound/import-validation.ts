import { z } from "zod";
import type { ZvooveCandidate } from "../schemas/candidate";

// Mirrors lib/validation/start-form.ts's exact email/phone rules — a
// Zvoove-imported applicant is held to the same data-quality bar as a
// self-service one. Only the four approved import fields are checked
// here; nothing else on the candidate DTO is read.
const phoneRegex = /^[0-9+\-()\s]+$/;

const zvooveImportFieldsSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().min(1).email(),
  phone: z.string().min(1).regex(phoneRegex),
});

export type ZvooveImportFields = z.infer<typeof zvooveImportFieldsSchema>;

export type ValidateZvooveImportFieldsResult =
  | { valid: true; fields: ZvooveImportFields }
  | { valid: false };

/**
 * Validates exactly the four approved import fields (firstName,
 * lastName, email, address.phone1) from an already-fetched candidate
 * DTO. Missing/null/malformed email or phone1 (both legitimately
 * optional per the real Zvoove contract, per T2's schema, but required
 * by `applicants.email`/`applicants.phone`'s NOT NULL columns) fail
 * validation here rather than reaching the database as a constraint
 * violation.
 */
export function validateZvooveImportFields(candidate: ZvooveCandidate): ValidateZvooveImportFieldsResult {
  const result = zvooveImportFieldsSchema.safeParse({
    firstName: candidate.firstName,
    lastName: candidate.lastName,
    email: candidate.email ?? "",
    phone: candidate.address?.phone1 ?? "",
  });

  if (!result.success) {
    return { valid: false };
  }

  return { valid: true, fields: result.data };
}
