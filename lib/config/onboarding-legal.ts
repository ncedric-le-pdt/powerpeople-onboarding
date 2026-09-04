// Legal configuration for the Review step. PRIVACY_NOTICE_URL points at
// the real Datenschutz document supplied by Power People (served as a
// static asset — see public/legal/datenschutz/). PRIVACY_NOTICE_VERSION
// identifies which revision of that document applicants are shown; it
// is stored per-applicant on submission (applicant_profiles.privacy_
// notice_version) so historical acknowledgements stay tied to the
// version they actually saw.
//
// Immutable-by-convention: once a version has been shown/acknowledged,
// its file and path must never be replaced in place — a later revised
// document gets a new dated-and-numbered folder and a new version
// string here, never an overwrite of this one. Existing stored
// acknowledgements are never rewritten regardless. The version string
// is dated to the day (not just the month) specifically so a second
// revision released within the same month still gets a distinct,
// unambiguous identifier.

export const PRIVACY_NOTICE_URL = "/legal/datenschutz/2026-09-04-v1/Datenschutz.pdf";

export const PRIVACY_NOTICE_VERSION = "2026-09-04-v1";
