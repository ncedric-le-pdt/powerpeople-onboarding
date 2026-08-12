import "server-only";

// No stable internal applicant number exists anywhere in this project's
// schema (confirmed by inspection before writing this file — no
// applicant_number/reference_number/external_id column, no sequence, no
// generated code anywhere in supabase/migrations or lib/). Per the
// ticket's own explicit fallback rule, every export filename therefore
// uses FirstName_LastName[_Date] only. If a stable applicant number is
// ever introduced, it belongs inserted here, not duplicated at each
// call site.

const INVALID_FILENAME_CHARS = /[\\/:*?"<>|]/g;
const WHITESPACE_RUN = /\s+/g;

const FALLBACK_FIRST_NAME = "Bewerber";
const FALLBACK_LAST_NAME = "Unbekannt";

/**
 * Strips characters invalid in Windows/macOS/Linux filenames and
 * collapses internal whitespace to underscores — umlauts (ä/ö/ü/ß) are
 * left as-is, since UTF-8 filenames are valid on every platform this
 * portal targets and transliterating would make the file name less
 * recognizable to Office, not more. Falls back to a fixed placeholder
 * rather than ever producing an empty segment (e.g. a null/blank name).
 */
function sanitizeNameSegment(value: string | null, fallback: string): string {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") {
    return fallback;
  }
  const cleaned = trimmed.replace(INVALID_FILENAME_CHARS, "").replace(WHITESPACE_RUN, "_");
  return cleaned === "" ? fallback : cleaned;
}

/** "Cedric_Nguefack" — the shared name segment every export filename starts with. */
export function buildApplicantNameSegment(firstName: string | null, lastName: string | null): string {
  const first = sanitizeNameSegment(firstName, FALLBACK_FIRST_NAME);
  const last = sanitizeNameSegment(lastName, FALLBACK_LAST_NAME);
  return `${first}_${last}`;
}

/**
 * YYYY-MM-DD in UTC. Takes a Date rather than reading the clock itself,
 * so the ZIP filename and the export-history row it's paired with always
 * agree on exactly the same instant — the caller reads the clock once
 * and passes it to everything that needs "now".
 */
export function formatExportDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** e.g. "Cedric_Nguefack_2026-08-15_Export.zip" */
export function buildExportZipFilename(firstName: string | null, lastName: string | null, date: Date): string {
  return `${buildApplicantNameSegment(firstName, lastName)}_${formatExportDate(date)}_Export.zip`;
}

/** e.g. "Cedric_Nguefack_Personalfragebogen.pdf" */
export function buildPersonalfragebogenFilename(firstName: string | null, lastName: string | null): string {
  return `${buildApplicantNameSegment(firstName, lastName)}_Personalfragebogen.pdf`;
}
