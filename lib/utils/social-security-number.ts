// German Sozialversicherungsnummer (Versicherungsnummer der
// Rentenversicherung) normalization and validation. Generic and
// reusable — no dependency on onboarding-specific types, mirroring
// tax-id.ts's precedent for small, dependency-free identifier utilities
// living in lib/utils.

/**
 * Normalizes a raw Sozialversicherungsnummer input into its compact
 * 12-character form: trims leading/trailing whitespace, removes internal
 * whitespace, and uppercases the letter. Always returns a string — this
 * does not validate the result (see isValidSocialSecurityNumber for
 * that), so it never throws. No formatting, spacing, or separators are
 * added.
 */
export function normalizeSocialSecurityNumber(value: string): string {
  return value.trim().replace(/\s+/g, "").toUpperCase();
}

// § 2 VKVV: 2-digit Bereichsnummer, 6-digit birth date (TTMMJJ), the
// initial letter of the birth surname, 2-digit Seriennummer, 1 check
// digit. Only the structure is checked — the embedded date and letter
// are deliberately never cross-checked against the applicant's own
// date of birth or surname (the date part may legitimately differ, see
// § 2 VKVV's own special provisions).
const SOCIAL_SECURITY_NUMBER_PATTERN = /^[0-9]{8}[A-Z][0-9]{3}$/;

const CHECK_DIGIT_WEIGHTS = [2, 1, 2, 5, 7, 1, 2, 1, 2, 1, 2, 1];

function digitSum(value: number): number {
  let sum = 0;
  let remaining = value;
  while (remaining > 0) {
    sum += remaining % 10;
    remaining = Math.floor(remaining / 10);
  }
  return sum;
}

/**
 * Check-digit procedure from § 2 Abs. 6 VKVV: the letter is replaced by
 * its two-digit position in the alphabet (A = 01 ... Z = 26), the
 * resulting twelve digits are multiplied by 2, 1, 2, 5, 7, 1, 2, 1, 2,
 * 1, 2, 1, the digit sums of the products are added, and the remainder
 * of that total divided by 10 is the check digit.
 */
function computeCheckDigit(firstElevenCharacters: string): number {
  const letterPosition = firstElevenCharacters.charCodeAt(8) - "A".charCodeAt(0) + 1;
  const digits =
    firstElevenCharacters.slice(0, 8) +
    String(letterPosition).padStart(2, "0") +
    firstElevenCharacters.slice(9, 11);

  let total = 0;
  for (let index = 0; index < CHECK_DIGIT_WEIGHTS.length; index++) {
    total += digitSum(Number(digits[index]) * CHECK_DIGIT_WEIGHTS[index]);
  }
  return total % 10;
}

/**
 * Validates an already-normalized Sozialversicherungsnummer (see
 * normalizeSocialSecurityNumber): must match the 12-character § 2 VKVV
 * structure, and the twelfth character must match the check digit
 * computed from the first eleven.
 */
export function isValidSocialSecurityNumber(normalizedValue: string): boolean {
  if (!SOCIAL_SECURITY_NUMBER_PATTERN.test(normalizedValue)) {
    return false;
  }
  return computeCheckDigit(normalizedValue) === Number(normalizedValue[11]);
}
