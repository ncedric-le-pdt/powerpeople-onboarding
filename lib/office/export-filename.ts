import "server-only";
import { cleanNameText, truncateToBytes } from "@/lib/uploads/safe-filename";

// No stable internal applicant number exists anywhere in this project's
// schema (confirmed by inspection before writing this file — no
// applicant_number/reference_number/external_id column, no sequence, no
// generated code anywhere in supabase/migrations or lib/). Per the
// ticket's own explicit fallback rule, every export filename therefore
// uses FirstName_LastName[_Date] only. If a stable applicant number is
// ever introduced, it belongs inserted here, not duplicated at each
// call site.

/** Per name segment, so that first + last + date stay well below filesystem limits. */
const MAX_SEGMENT_BYTES = 80;
const WHITESPACE_RUN = /\s+/g;

const FALLBACK_FIRST_NAME = "Bewerber";
const FALLBACK_LAST_NAME = "Unbekannt";

/**
 * Strips characters invalid in Windows/macOS/Linux filenames (and invisible
 * ones, leading dots and excess length) and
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
  const cleaned = truncateToBytes(cleanNameText(trimmed, ""), MAX_SEGMENT_BYTES).trim().replace(WHITESPACE_RUN, "_");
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

/** HHmm in UTC — same convention/timezone as formatExportDate, so the two always agree on one read of the clock. */
export function formatExportTime(date: Date): string {
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hours}${minutes}`;
}

/**
 * e.g. "PowerPeople_Export_2026-08-15_1430.zip" — the outer batch ZIP's
 * own filename (Ticket: Batch Export). Unlike buildExportZipFilename,
 * this identifies a batch, not one applicant, so it carries no name
 * segment; HHmm is included (unlike the single-export filename) because
 * more than one batch export can plausibly happen on the same day.
 */
export function buildBatchExportZipFilename(date: Date): string {
  return `PowerPeople_Export_${formatExportDate(date)}_${formatExportTime(date)}.zip`;
}
