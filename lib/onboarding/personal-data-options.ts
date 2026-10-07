// Shared option lists for the personal-data step's controlled dropdowns.
// Imported by both the Zod schema (validation) and the form component
// (rendering), so there's exactly one place that defines what's allowed.
//
// branch/Standort (urgent access-control ticket): value === label,
// exactly like gender/marital status below — the 5 branch names are
// already the display text. BRANCH_VALUES itself lives in
// lib/data/branches.ts (the single canonical source, also imported by
// the Office authorization layer), not duplicated here.
//
// Value encoding: German canonical text (value === label, e.g.
// { value: "Männlich", label: "Männlich" }), matching what a handful of
// early Ticket 5.2 test saves already wrote to the database before this
// project's enum convention was settled. Ticket 5.2.1's initial pass
// used English snake_case values instead; a few test rows written
// during that window still contain those English values ("female",
// "single", etc.). See the legacy-compatibility section below for how
// those are handled without ever silently discarding them.

import { BRANCH_VALUES } from "@/lib/data/branches";

export type PersonalDataOption = {
  value: string;
  label: string;
};

export const BRANCH_OPTIONS: PersonalDataOption[] = BRANCH_VALUES.map((value) => ({
  value,
  label: value,
}));

export const BRANCH_VALUES_SET = new Set<string>(BRANCH_VALUES);

// Anrede (Ticket #79): exactly Herr/Frau, value === label. Deliberately a
// separate field from gender above — no other options are offered.
export const SALUTATION_OPTIONS: PersonalDataOption[] = [
  { value: "Herr", label: "Herr" },
  { value: "Frau", label: "Frau" },
];

export const SALUTATION_VALUES = new Set(SALUTATION_OPTIONS.map((option) => option.value));

export const GENDER_OPTIONS: PersonalDataOption[] = [
  { value: "Männlich", label: "Männlich" },
  { value: "Weiblich", label: "Weiblich" },
  { value: "Divers", label: "Divers" },
  { value: "Keine Angabe", label: "Keine Angabe" },
];

// Familienstand choices offered for NEW applicant input. The stored value
// for the first option stays "Ledig" (only its label changed — Zvoove maps
// it to NotMarried, exports and legacy rows keep working). "Geschieden" is
// no longer offered, but historical rows still hold it: see
// MARITAL_STATUS_DISPLAY_OPTIONS and maritalStatusFallbackLabel below.
export const MARITAL_STATUS_OPTIONS: PersonalDataOption[] = [
  { value: "Ledig", label: "Ledig / Sonstiges" },
  { value: "Verheiratet", label: "Verheiratet" },
];

// Read-only contexts (Review, Office, Lohn, XLSX) label every value that
// can exist in the database, including the retired "Geschieden", so a
// historical record keeps reading cleanly. Never used for input validation.
export const MARITAL_STATUS_DISPLAY_OPTIONS: PersonalDataOption[] = [
  ...MARITAL_STATUS_OPTIONS,
  { value: "Geschieden", label: "Geschieden" },
];

// Applicant form only: a stored, no-longer-offered value stays visible but
// must be replaced before the next save (the schema rejects it).
export function maritalStatusFallbackLabel(value: string): string {
  return value === "Geschieden"
    ? "Geschieden (bitte neu auswählen)"
    : `${value} (gespeicherter Wert)`;
}

export const GENDER_VALUES = new Set(GENDER_OPTIONS.map((option) => option.value));
export const MARITAL_STATUS_VALUES = new Set(
  MARITAL_STATUS_OPTIONS.map((option) => option.value),
);

// Legacy-compatibility strategy:
// A handful of rows saved during Ticket 5.2.1's brief English-value
// window contain "male" / "female" / "diverse" / "not_specified" and
// "single" / "married" / ... instead of the German canonical values
// above. Rather than reject those on load (which would look like the
// applicant's data vanished) or silently keep accepting English values
// forever (which would fork the schema's vocabulary indefinitely), we:
//   1. Map a recognized legacy value to its German canonical equivalent
//      the moment it's loaded (see personal-data/page.tsx) — the form
//      then shows it as an already-selected, valid German option.
//   2. Never touch values that aren't in the legacy map — including
//      values that are already German canonical text, which pass
//      through unchanged — so nothing is rewritten that doesn't need
//      to be.
//   3. Leave genuinely unrecognized values (neither legacy English nor
//      current German) to the existing fallback-option mechanism in
//      personal-data-form.tsx, which still displays them rather than
//      hiding them.
//   4. The Zod schema (personal-data-schema.ts) only ever accepts the
//      German canonical values on save — so the *next* successful save
//      persists the mapped German value, and the legacy English value
//      is naturally retired without a migration or backfill script.
const LEGACY_GENDER_VALUE_MAP: Record<string, string> = {
  male: "Männlich",
  female: "Weiblich",
  diverse: "Divers",
  not_specified: "Keine Angabe",
};

const LEGACY_MARITAL_STATUS_VALUE_MAP: Record<string, string> = {
  single: "Ledig",
  married: "Verheiratet",
  divorced: "Geschieden",
  widowed: "Verwitwet",
  registered_partnership: "Eingetragene Lebenspartnerschaft",
  separated: "Getrennt lebend",
  not_specified: "Keine Angabe",
};

export function resolveLegacyGenderValue(value: string): string {
  return LEGACY_GENDER_VALUE_MAP[value] ?? value;
}

export function resolveLegacyMaritalStatusValue(value: string): string {
  return LEGACY_MARITAL_STATUS_VALUE_MAP[value] ?? value;
}
