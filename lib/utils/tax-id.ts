// German Steuer-ID (Steuerliche Identifikationsnummer) normalization
// and validation. Generic and reusable — no dependency on
// onboarding-specific types, mirroring iban.ts's precedent for small,
// dependency-free identifier utilities living in lib/utils.

/**
 * Normalizes a raw Tax ID input into digits-only form: trims
 * leading/trailing whitespace and removes internal whitespace. Always
 * returns a string — this does not validate the result (see
 * isValidTaxId for that), so it never throws. No formatting, spacing,
 * or separators are added.
 */
export function normalizeTaxId(value: string): string {
  return value.trim().replace(/\s+/g, "");
}

const TAX_ID_LENGTH = 11;
const TAX_ID_DIGITS_PATTERN = /^[0-9]+$/;

/**
 * ISO/IEC 7064 MOD 11,10 check-digit procedure, as specified by the
 * Bundeszentralamt für Steuern for the German Steuer-ID: processes the
 * first ten digits one at a time, carrying a running "product" value
 * forward, and derives the eleventh (check) digit from its final state.
 */
function computeCheckDigit(firstTenDigits: string): number {
  let product = 10;
  for (const char of firstTenDigits) {
    const digit = Number(char);
    let sum = (digit + product) % 10;
    if (sum === 0) {
      sum = 10;
    }
    product = (sum * 2) % 11;
  }
  let checkDigit = 11 - product;
  if (checkDigit === 10) {
    checkDigit = 0;
  }
  return checkDigit;
}

/**
 * Validates an already-normalized Tax ID (see normalizeTaxId): must be
 * exactly 11 digits, and the eleventh digit must match the checksum
 * computed from the first ten via the official Mod 11,10 procedure.
 */
export function isValidTaxId(normalizedTaxId: string): boolean {
  if (normalizedTaxId.length !== TAX_ID_LENGTH) {
    return false;
  }
  if (!TAX_ID_DIGITS_PATTERN.test(normalizedTaxId)) {
    return false;
  }

  const firstTenDigits = normalizedTaxId.slice(0, 10);
  const checkDigit = Number(normalizedTaxId[10]);
  return computeCheckDigit(firstTenDigits) === checkDigit;
}
