// The PowerPeople branches/Standorte — the single canonical source for
// this fixed vocabulary, imported by both the applicant-facing Personal
// Data step (lib/onboarding/personal-data-options.ts) and the Office
// authorization layer (lib/office/authorization.ts and everything that
// threads a branch through to office_* RPCs). Matches
// public.branch_enum exactly, including the order; a value added here
// without a matching migration (or vice versa) is a bug. The applicant
// questionnaire records the branch label from the form catalog, so a new
// branch also needs a new catalog version (lib/onboarding/form-catalog.ts).

export const BRANCH_VALUES = ["Mannheim", "Hannover", "Stuttgart", "Frankfurt", "Berlin", "Hamburg"] as const;

export type Branch = (typeof BRANCH_VALUES)[number];

const BRANCH_SET: Set<string> = new Set(BRANCH_VALUES);

export function isBranch(value: string): value is Branch {
  return BRANCH_SET.has(value);
}
