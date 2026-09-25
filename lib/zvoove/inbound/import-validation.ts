import { z } from "zod";
import type { ZvooveCandidate } from "../schemas/candidate";

// firstName/lastName are guaranteed non-blank by Zvoove's own API
// contract (CandidateDetailsV3Response's own `required` list, minLength
// 1) — checked here only as a defensive backstop, never expected to
// fail against a real candidate.
const nameSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
});

const emailSchema = z.string().min(1).email();

export type ZvooveImportFields = {
  firstName: string;
  lastName: string;
  email: string;
  /** Genuinely optional (Ticket 2–5) — null when absent, never a placeholder. */
  phone: string | null;
};

export type ValidateZvooveImportFieldsResult =
  | { valid: true; fields: ZvooveImportFields }
  | { valid: false; reason: "data_incomplete" | "email_missing" };

/**
 * Validates the fields needed to import a Zvoove candidate into
 * PowerPeople.
 *
 * Phone (address.phone1) no longer blocks import at all: present and
 * non-blank is stored verbatim, otherwise the applicant is imported
 * with phone = null (applicants.phone is nullable — see the Ticket 2–5
 * migration) — never a placeholder like "-" or "unknown". Date of
 * birth, address, and externalPayrollEmployeeNumber were never read by
 * this function and still aren't.
 *
 * Email is the one field the normal automatic-invitation path actually
 * needs, so a missing or malformed value is reported as its own
 * distinct reason ("email_missing") rather than lumped in with a
 * genuine data problem — callers route this to a retryable state
 * (the business expectation is that email normally arrives with the
 * candidate, and will be added in Zvoove shortly if it doesn't), never
 * an administratively-blocked one.
 */
export function validateZvooveImportFields(candidate: ZvooveCandidate): ValidateZvooveImportFieldsResult {
  const nameResult = nameSchema.safeParse({ firstName: candidate.firstName, lastName: candidate.lastName });
  if (!nameResult.success) {
    return { valid: false, reason: "data_incomplete" };
  }

  const emailResult = emailSchema.safeParse(candidate.email ?? "");
  if (!emailResult.success) {
    return { valid: false, reason: "email_missing" };
  }

  const rawPhone = candidate.address?.phone1?.trim();
  const phone = rawPhone && rawPhone.length > 0 ? rawPhone : null;

  return {
    valid: true,
    fields: {
      firstName: nameResult.data.firstName,
      lastName: nameResult.data.lastName,
      email: emailResult.data,
      phone,
    },
  };
}
