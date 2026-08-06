// Extracted verbatim from lib/applicants/review-service.ts (Ticket
// 5.12.2A) — behavior is byte-for-byte unchanged from the original
// unexported function. The only reason to move it here is that it was
// pure logic trapped inside a "server-only" file, making it impossible
// to unit test without weakening that guard; this module itself imports
// nothing and has no server/client restriction of its own, so it is safe
// to import from anywhere, including Vitest.

/**
 * Masks all but the last 4 characters of a sensitive value (IBAN, tax
 * ID). A value with 4 or fewer characters is masked in full — showing
 * "the last 4" of a value that short would just be the whole value, so
 * full masking is the safe default instead. Never returns the original
 * value.
 */
export function maskTrailing4(value: string | null): string {
  if (value === null) {
    return "–";
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return "–";
  }
  if (trimmed.length <= 4) {
    return "•".repeat(trimmed.length);
  }
  const visible = trimmed.slice(-4);
  return "•".repeat(trimmed.length - 4) + visible;
}
