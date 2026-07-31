import { z } from "zod";

// Generic, reusable Zod string helpers shared across onboarding step
// schemas (Personal Data, Address, and future steps). Domain-specific
// validators — a name's character class, a date-of-birth calendar
// check, a house-number or phone pattern — stay local to their own
// step's schema file. Only the truly generic, field-agnostic helpers
// belong here.

/**
 * Free-text optional field: trimmed and length-limited, no fixed
 * vocabulary. Empty string is always valid (the field simply hasn't
 * been filled in yet); the client/server payload boundary is
 * responsible for converting "" to null before persisting.
 */
export function optionalText(maxLength: number) {
  return z
    .string()
    .trim()
    .max(maxLength, `Bitte geben Sie höchstens ${maxLength} Zeichen ein.`);
}

/**
 * Controlled-choice optional field: empty string (nothing selected) is
 * always allowed; any non-empty value must be one of the canonical
 * option values. This is the backward-compatibility strategy
 * established in Ticket 5.2.1: a value that predates the current
 * option list is never silently accepted and re-saved as-is — the
 * applicant must consciously pick a supported value before the step can
 * be saved again. The UI layer is responsible for still *displaying* an
 * unrecognized stored value rather than hiding it, so nothing is
 * silently deleted on load; only the save path enforces the canonical
 * set.
 */
export function optionalFromSet(allowedValues: Set<string>, message: string) {
  return z
    .string()
    .trim()
    .refine((value) => value === "" || allowedValues.has(value), message);
}

/**
 * Required plain-text field: trimmed, non-empty, length-limited. No
 * character-class restriction — for fields where any character should
 * be allowed (street, city, postal code), as opposed to fields with a
 * narrower alphabet of their own (like personal names).
 */
export function requiredText(maxLength: number, requiredMessage: string) {
  return z
    .string()
    .trim()
    .min(1, requiredMessage)
    .max(maxLength, `Bitte geben Sie höchstens ${maxLength} Zeichen ein.`);
}
