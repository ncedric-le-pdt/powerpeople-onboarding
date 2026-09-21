// Transformations, lookup, and search over the static records in
// ./countries.ts. Kept separate from that file (data + types only) and
// from the UI components (rendering + interaction only), per Ticket
// 5.2.1's polish pass — one place owns "how do we turn country data
// into something searchable/displayable."

import { COUNTRIES, type CountryRecord } from "@/lib/data/countries";
import { normalizeForSearch } from "@/lib/utils/text-search";

// Flags are Unicode regional-indicator emoji, computed deterministically
// from the ISO 3166-1 alpha-2 code rather than hand-typed (each letter
// A-Z maps to one regional-indicator symbol; a flag is just the two
// symbols for its two-letter code concatenated). Rendering still
// depends on the operating system/font — some platforms show a plain
// two-letter code instead of a rendered flag glyph.
function regionalIndicatorSymbol(letter: string): string {
  return String.fromCodePoint(0x1f1e6 + (letter.toUpperCase().charCodeAt(0) - 65));
}

export function getCountryFlag(code: string): string {
  return code.toUpperCase().split("").map(regionalIndicatorSymbol).join("");
}

export function getCountryByCode(code: string): CountryRecord | undefined {
  return COUNTRIES.find((country) => country.code === code);
}

/**
 * Exact-match only (Ticket T9.2) — deliberately not fuzzy/case-
 * insensitive/alias-aware. applicant_profiles.country is validated at
 * write time against this exact catalog's `name` values
 * (lib/onboarding/address-schema.ts's `optionalFromSet(COUNTRY_NAMES, ...)`),
 * so every value already reaching here is guaranteed byte-identical to
 * one of these names. A fuzzy matcher would reintroduce exactly the
 * guessing risk the Zvoove export's fail-closed country rule exists to
 * prevent.
 */
export function getCountryCodeByName(name: string): string | undefined {
  return COUNTRIES.find((country) => country.name === name)?.code;
}

export const normalizeCountrySearch = normalizeForSearch;

function searchTermsFor(country: CountryRecord): string[] {
  return [
    country.name,
    country.code,
    country.nationalityLabel,
    ...(country.searchAliases ?? []),
  ].filter((term): term is string => Boolean(term));
}

/** Reusable plain-data search over COUNTRIES — not used by the interactive
 * combobox directly (it filters its own pre-built options), but kept as
 * the single canonical country-matching implementation for any other
 * caller (tests, future server-side use, etc.). */
export function searchCountries(query: string): CountryRecord[] {
  const normalizedQuery = normalizeCountrySearch(query);
  if (!normalizedQuery) return COUNTRIES;
  return COUNTRIES.filter((country) =>
    searchTermsFor(country).some((term) =>
      normalizeCountrySearch(term).includes(normalizedQuery),
    ),
  );
}

export type CountryComboboxOption = {
  value: string;
  label: string;
  searchTerms: string[];
  /** ISO code, rendered visually secondary in the listbox row. Optional
   * so a synthetic fallback option for an unrecognized stored value
   * (built outside this module) can omit it — there's no ISO code to
   * show for a value that isn't a real country. */
  secondaryText?: string;
};

// The flag is baked directly into `label` (e.g. "🇩🇪 Deutschland") rather
// than rendered as a separate element — a native <input>'s value is a
// plain string, so this is the simplest way to show the flag in both
// the closed control and the listbox. It also means the flag is never
// the *only* label: the country text is always right next to it in the
// same string, and screen readers announce flag emoji by name too.
function withFlag(flag: string, text: string): string {
  return `${flag} ${text}`;
}

/** Birth-country options: label is always the plain country name. */
export function buildCountryOptions(): CountryComboboxOption[] {
  return COUNTRIES.map((country) => ({
    value: country.name,
    label: withFlag(getCountryFlag(country.code), country.name),
    searchTerms: searchTermsFor(country),
    secondaryText: country.code,
  }));
}

/**
 * Nationality options: the stored *value* is still the country name (DB
 * compatibility), but the displayed *label* prefers the German demonym
 * where one is confidently known, falling back to the plain country
 * name otherwise.
 */
export function buildNationalityOptions(): CountryComboboxOption[] {
  return COUNTRIES.map((country) => ({
    value: country.name,
    label: withFlag(getCountryFlag(country.code), country.nationalityLabel ?? country.name),
    searchTerms: searchTermsFor(country),
    secondaryText: country.code,
  }));
}

export const COUNTRY_NAMES = new Set(COUNTRIES.map((country) => country.name));
