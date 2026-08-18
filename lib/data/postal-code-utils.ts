// Lookup/validation helpers over the static table in
// ./german-postal-codes.ts. Kept separate from that data file, mirroring
// country-utils.ts's own split from countries.ts.

import { GERMAN_POSTAL_CODE_CITIES } from "@/lib/data/german-postal-codes";

const GERMAN_POSTAL_CODE_PATTERN = /^\d{5}$/;

export function isWellFormedGermanPostalCode(value: string): boolean {
  return GERMAN_POSTAL_CODE_PATTERN.test(value);
}

/**
 * The city/locality(ies) a real German postal code resolves to — null
 * for anything not well-formed (not exactly 5 digits) or not present in
 * the table (a syntactically valid but non-existent PLZ). Never returns
 * an empty array: every code present in the table has at least one
 * city, so "known but zero cities" cannot happen.
 *
 * Most postal codes resolve to exactly one city; some legitimately
 * resolve to several (shared codes across small neighboring towns) —
 * callers must not silently pick the first entry for those, since that
 * could resolve to the wrong locality.
 */
export function lookupGermanPostalCodeCities(postalCode: string): readonly string[] | null {
  if (!isWellFormedGermanPostalCode(postalCode)) {
    return null;
  }
  return GERMAN_POSTAL_CODE_CITIES[postalCode] ?? null;
}

export function isKnownGermanPostalCode(postalCode: string): boolean {
  return lookupGermanPostalCodeCities(postalCode) !== null;
}
