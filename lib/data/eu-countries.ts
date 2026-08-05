import { COUNTRIES, type CountryRecord } from "@/lib/data/countries";

// EU-membership classification (Ticket 5.11.6B). A pure, dependency-free
// module — no database access, no React, no Next.js — so it can be
// imported from both client and server code, and mirrored by hand in
// SQL (see the derive_is_eu_citizen_from_nationality migration) for the
// database-side source of truth.
//
// Membership is defined by stable ISO 3166-1 alpha-2 country *codes*
// from the existing lib/data/countries.ts dataset, never by the German
// display label (COUNTRIES entries could theoretically be relabeled
// without their code changing, and a label match would silently break
// this classification). Never derived from birthplace/country_of_birth —
// only from the applicant's selected nationality.
//
// Current official member list (verified against the European Union's
// own institutional list of member states, europa.eu/european-union/
// about-eu/countries_en, as of this ticket): 27 states. This list must
// be reviewed and updated by hand whenever EU membership changes
// (accession or withdrawal) — it is not derived from any external
// service and there is no automated update path.
//
// Deliberately EXCLUDED, even though closely associated with the EU:
//   - EEA-only states (Iceland, Liechtenstein, Norway) — EEA membership
//     grants single-market access, not EU citizenship.
//   - Switzerland — EFTA member with bilateral treaties, neither EU nor
//     EEA.
//   - The United Kingdom — left the EU on 2020-01-31 (Brexit); no longer
//     a member.
//   - EU candidate/applicant countries (e.g. Turkey, Ukraine) — candidacy
//     is not membership.
export const EU_COUNTRY_CODES = new Set<string>([
  "AT", // Österreich
  "BE", // Belgien
  "BG", // Bulgarien
  "HR", // Kroatien
  "CY", // Zypern
  "CZ", // Tschechien
  "DK", // Dänemark
  "EE", // Estland
  "FI", // Finnland
  "FR", // Frankreich
  "DE", // Deutschland
  "GR", // Griechenland
  "HU", // Ungarn
  "IE", // Irland
  "IT", // Italien
  "LV", // Lettland
  "LT", // Litauen
  "LU", // Luxemburg
  "MT", // Malta
  "NL", // Niederlande
  "PL", // Polen
  "PT", // Portugal
  "RO", // Rumänien
  "SK", // Slowakei
  "SI", // Slowenien
  "ES", // Spanien
  "SE", // Schweden
]);

/**
 * Resolves a stored nationality/country value (the German country
 * *name*, matching how COUNTRIES.name is persisted — see countries.ts's
 * own header comment) back to its canonical CountryRecord. Returns
 * undefined for an empty, legacy, or otherwise unrecognized stored
 * value — the caller decides what that means (see
 * deriveEuCitizenshipFromNationality below).
 */
export function resolveCountryByStoredValue(value: string): CountryRecord | undefined {
  return COUNTRIES.find((country) => country.name === value);
}

export type DerivedEuCitizenship = true | false | null;

/**
 * Derives EU citizenship from a stored nationality value alone — never
 * from country_of_birth, never from any other field. Recognized EU
 * nationality → true. Recognized non-EU nationality → false. Empty,
 * unrecognized, or legacy (pre-dating the current COUNTRIES list) value
 * → null, meaning "not yet determinable" — deliberately never coerced
 * to false, since a null here must trigger a "please complete your
 * nationality" state in the UI, not a silent non-EU classification.
 */
export function deriveEuCitizenshipFromNationality(value: string): DerivedEuCitizenship {
  const country = resolveCountryByStoredValue(value);
  if (!country) {
    return null;
  }
  return EU_COUNTRY_CODES.has(country.code);
}
