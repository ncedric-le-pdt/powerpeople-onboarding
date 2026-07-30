// Tiny shared primitive so accent/case-insensitive matching is not
// reimplemented separately in the generic SearchableCombobox and in
// lib/data/country-utils.ts's country-specific search helpers.

const COMBINING_DIACRITICAL_MARKS = /[\u0300-\u036f]/g;

export function normalizeForSearch(value: string): string {
  return value.normalize("NFD").replace(COMBINING_DIACRITICAL_MARKS, "").toLowerCase();
}
