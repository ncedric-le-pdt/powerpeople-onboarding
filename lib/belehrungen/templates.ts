import "server-only";
import path from "path";
import type { BelehrungType } from "@/lib/belehrungen/types";
import type { PageOrigin } from "@/lib/belehrungen/pdf/content-stream-surgery";

// Centralized, immutable-by-convention template registry. Every
// integrity/positional fact the generator needs to trust a source PDF
// and locate its fields lives here — nothing in generate-belehrung-pdf.ts
// or the content-stream module hardcodes a coordinate, hash, or expected
// text string. A future changed source PDF (even a whitespace-only
// change) gets a NEW entry with a new templateVersion; an existing
// version's file, hash, and field metadata are never edited in place —
// same convention as lib/config/onboarding-legal.ts's
// PRIVACY_NOTICE_VERSION.
//
// Coordinates below were derived by direct inspection of the source
// PDFs' own content streams (decoded via each embedded font's
// /ToUnicode CMap) and cross-checked against PyMuPDF word-level
// bounding boxes as a second, independent measurement — not guessed.
// See the Ticket 2 report for the exact investigation.

// Template-level field metadata only — never the applicant's actual
// runtime values (new date text, name text). generate-belehrung-pdf.ts
// resolves those from validated input and merges them with this
// metadata immediately before calling into the content-stream module;
// nothing here is ever mutated per-request.

export type BelehrungDateFieldSpec = {
  kind: "date-removal";
  expectedBlockText: string;
  expectedOrigin: PageOrigin;
  oldDateText: string;
  insertion: { dx: number; dy: number; size: number };
};

export type BelehrungAnchorFieldSpec = {
  kind: "anchor";
  /** Which validated applicant-input value this field's overlay text is drawn from. */
  source: "firstName" | "lastName" | "fullName";
  expectedAnchorText: string;
  expectedOrigin: PageOrigin;
  /** maxWidth: measured usable blank width in points — see content-stream-surgery.ts's fitOverlayFontSize. */
  insertion: { dx: number; dy: number; size: number; maxWidth: number };
};

export type BelehrungTemplateFieldSpec = BelehrungDateFieldSpec | BelehrungAnchorFieldSpec;

export type BelehrungTemplate = {
  type: BelehrungType;
  templateVersion: string;
  /** Repo-root-relative; resolved via path.join(process.cwd(), sourcePath) at load time. */
  sourcePath: string;
  expectedSha256: string;
  expectedPageCount: number;
  /** 0-indexed page that is actually edited. */
  pageIndex: number;
  expectedPageSize: { width: number; height: number };
  expectedPageRotation: number;
  fields: BelehrungTemplateFieldSpec[];
};

const SOURCE_DIR = "lib/belehrungen/templates/source";
const A4 = { width: 595.32001, height: 841.92004 };

const OLD_DATE_TEXT = "28.08.2026";

// Both the fullName anchor and the date-removal field below target the
// exact same single block (the whole declaration line is one TJ run in
// the source PDF) — factored out once so the two fields can never
// silently drift out of sync with each other.
const FOLGEBELEHRUNG_DECLARATION_LINE_TEXT =
  "Name, Datum und Unterschrift:            , 28.08.2026___________________________________________";

const SICHERHEITSBELEHRUNG_V1: BelehrungTemplate = {
  type: "sicherheitsbelehrung",
  templateVersion: "2026-08-28-v1",
  sourcePath: path.posix.join(SOURCE_DIR, "Sicherheitsbelehrung.pdf"),
  expectedSha256: "32c0f02bd4266d6f7369d9f9bf0fb472105a9bc1ad0a41f3c19f0bdc302e58d8",
  expectedPageCount: 2,
  pageIndex: 1,
  expectedPageSize: A4,
  expectedPageRotation: 0,
  fields: [
    {
      kind: "anchor",
      source: "lastName",
      expectedAnchorText: "Ich, Name:",
      expectedOrigin: { x: 62.04, y: 508.44 },
      // Blank run measured x=113.03..267.36 (next field's column start); 145pt leaves a safety margin.
      insertion: { dx: 53, dy: -0.4, size: 9, maxWidth: 145 },
    },
    {
      kind: "anchor",
      source: "firstName",
      expectedAnchorText: "Vorname",
      expectedOrigin: { x: 324.12, y: 508.44 },
      // Blank run measured starting x=369.01; page right margin gives comparable room to the Name field.
      insertion: { dx: 47, dy: -0.4, size: 9, maxWidth: 140 },
    },
    {
      kind: "date-removal",
      expectedBlockText: "wurde am: 28.08.2026 ",
      expectedOrigin: { x: 62.04, y: 486.0 },
      oldDateText: OLD_DATE_TEXT,
      insertion: { dx: 54.46, dy: -0.4, size: 9 },
    },
    {
      // "Ort, Datum" line — Ort itself is never populated in V1 (see
      // generate-belehrung-pdf.ts's location handling); only the date
      // half of this field is touched.
      kind: "date-removal",
      expectedBlockText: "28.08.2026",
      expectedOrigin: { x: 155.64, y: 408.96 },
      oldDateText: OLD_DATE_TEXT,
      insertion: { dx: 1.96, dy: -0.36, size: 9 },
    },
  ],
};

const FOLGEBELEHRUNG_V1: BelehrungTemplate = {
  type: "folgebelehrung",
  templateVersion: "2026-08-28-v1",
  sourcePath: path.posix.join(SOURCE_DIR, "Folgebelehrung.pdf"),
  expectedSha256: "ad138604afb94a09179b5f7372a8882455de92dd87fd26f092d048750ed88679",
  expectedPageCount: 2,
  pageIndex: 1,
  expectedPageSize: A4,
  expectedPageRotation: 0,
  fields: [
    {
      kind: "anchor",
      source: "fullName",
      expectedAnchorText: FOLGEBELEHRUNG_DECLARATION_LINE_TEXT,
      expectedOrigin: { x: 56.64, y: 253.8 },
      // Blank run x=186.64..~248.5 (where the date field below starts) — 58pt keeps a safety margin.
      insertion: { dx: 130, dy: -0.2, size: 8.04, maxWidth: 58 },
    },
    {
      kind: "date-removal",
      expectedBlockText: FOLGEBELEHRUNG_DECLARATION_LINE_TEXT,
      expectedOrigin: { x: 56.64, y: 253.8 },
      oldDateText: OLD_DATE_TEXT,
      insertion: { dx: 191.86, dy: -0.2, size: 8.04 },
    },
  ],
};

const TEMPLATES: BelehrungTemplate[] = [SICHERHEITSBELEHRUNG_V1, FOLGEBELEHRUNG_V1];

export function findBelehrungTemplate(type: BelehrungType, templateVersion: string): BelehrungTemplate | undefined {
  return TEMPLATES.find((t) => t.type === type && t.templateVersion === templateVersion);
}

/**
 * The version a fresh generation should request for `type` — an
 * explicit fact, not a derived one. Deliberately NOT "the
 * lexicographically greatest registered version": that approach was
 * tried and rejected (see Ticket 3's own review) — it silently breaks
 * once a version number reaches two digits ("...v10" sorts before
 * "...v9" as a plain string), and "current" deserves to be a fact a
 * reviewer can see at a glance, not one they have to derive by sorting
 * every registered entry. References each template's own
 * `templateVersion` field directly (never a second, separately-typed
 * literal) so the two can never drift apart from each other.
 *
 * assertCurrentTemplateVersionsAreRegistered() below fails fast (at
 * module load, not at first request) if this map is ever edited to
 * point at a version that doesn't actually exist in TEMPLATES — e.g. a
 * typo, or a "current" bump that forgot to also add the new template
 * entry.
 */
export const CURRENT_TEMPLATE_VERSION_BY_TYPE: Record<BelehrungType, string> = {
  sicherheitsbelehrung: SICHERHEITSBELEHRUNG_V1.templateVersion,
  folgebelehrung: FOLGEBELEHRUNG_V1.templateVersion,
};

function assertCurrentTemplateVersionsAreRegistered(): void {
  for (const type of Object.keys(CURRENT_TEMPLATE_VERSION_BY_TYPE) as BelehrungType[]) {
    const version = CURRENT_TEMPLATE_VERSION_BY_TYPE[type];
    if (!findBelehrungTemplate(type, version)) {
      throw new Error(
        `CURRENT_TEMPLATE_VERSION_BY_TYPE.${type} ("${version}") has no matching entry in TEMPLATES — registry authoring bug`,
      );
    }
  }
}
assertCurrentTemplateVersionsAreRegistered();

export function getCurrentTemplateVersion(type: BelehrungType): string {
  return CURRENT_TEMPLATE_VERSION_BY_TYPE[type];
}

export function resolveTemplateSourcePath(template: BelehrungTemplate): string {
  return path.join(process.cwd(), template.sourcePath);
}
