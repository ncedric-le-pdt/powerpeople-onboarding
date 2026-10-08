// IBAN normalization and validation (ISO 13616). Generic and reusable —
// no dependency on onboarding-specific types, mirroring text-search.ts's
// precedent for small, domain-agnostic utilities living in lib/utils.
//
// Deliberately does NOT maintain a per-country length table or any
// country-specific formatting rules (see Ticket 5.4's scope decision) —
// only the universal 15-34 character length range and the Mod-97
// checksum, which together provide strong validation without the
// maintenance burden of a length table that would need updating as new
// IBAN countries are added.

/**
 * Normalizes a raw IBAN input into its canonical form: trims
 * leading/trailing whitespace, removes internal whitespace, and
 * uppercases letters. Always returns a string — this does not validate
 * the result (see isValidIban for that), so it never throws.
 */
export function normalizeIban(rawValue: string): string {
  return rawValue.trim().replace(/\s+/g, "").toUpperCase();
}

const IBAN_MIN_LENGTH = 15;
const IBAN_MAX_LENGTH = 34;
const IBAN_CHARACTER_PATTERN = /^[A-Z0-9]+$/;

/**
 * Computes `digits mod 97` for an arbitrarily long decimal digit
 * string, one digit at a time, so the running remainder never exceeds
 * 96 * 10 + 9 — far below Number.MAX_SAFE_INTEGER regardless of input
 * length. This is the standard technique for the ISO 13616 check,
 * which routinely operates on numbers with 30+ digits after letters
 * are expanded — far too long for a single JS number to represent
 * exactly if computed as one literal integer.
 */
function mod97(digits: string): number {
  let remainder = 0;
  for (const digit of digits) {
    remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

/**
 * ISO 13616 Mod-97 checksum. Algorithm: move the first four characters
 * (country code + two check digits) to the end of the string, replace
 * each letter with its two-digit alphabet position (A=10, B=11, ...,
 * Z=35), and the result is valid iff the resulting numeric string,
 * interpreted mod 97, equals 1.
 *
 * Assumes `normalizedIban` has already passed the length and
 * character-set checks in isValidIban — this function only computes
 * the checksum itself.
 */
function hasValidIbanChecksum(normalizedIban: string): boolean {
  const rearranged = normalizedIban.slice(4) + normalizedIban.slice(0, 4);
  const digits = Array.from(rearranged, (char) => {
    const code = char.charCodeAt(0);
    return code >= 65 && code <= 90 ? String(code - 55) : char;
  }).join("");
  return mod97(digits) === 1;
}

/**
 * Validates an already-normalized IBAN (see normalizeIban): must be
 * 15-34 alphanumeric characters and pass the ISO 13616 Mod-97 checksum.
 * No per-country length table or formatting rule is applied.
 */
export function isValidIban(normalizedIban: string): boolean {
  if (
    normalizedIban.length < IBAN_MIN_LENGTH ||
    normalizedIban.length > IBAN_MAX_LENGTH
  ) {
    return false;
  }
  if (!IBAN_CHARACTER_PATTERN.test(normalizedIban)) {
    return false;
  }
  return hasValidIbanChecksum(normalizedIban);
}

/**
 * Display-only grouping in blocks of four ("DE89 3704 0044 0532 0130 00").
 * Never used for storage or comparison; null / blank stays null.
 */
export function formatIbanForDisplay(value: string | null): string | null {
  const compact = value?.replace(/\s+/g, "") ?? "";
  if (compact === "") return null;
  return (compact.match(/.{1,4}/g) ?? []).join(" ");
}
