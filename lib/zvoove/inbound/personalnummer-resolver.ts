import "server-only";
import type { ZvooveCandidate } from "../schemas/candidate";

export type PersonalnummerResolution = { resolved: true; personalnummer: string } | { resolved: false };

/**
 * The Cockpit -> Transfer -> Applicant workflow's own identity
 * boundary (Ticket 1) — a deliberate SIBLING to resolvePersonalnummer
 * below, never a replacement of it. Callers must explicitly choose
 * which resolver matches the workflow they're implementing; nothing
 * here is auto-selected from candidate data.
 *
 * `candidate.id` is always present (the schema's own `required` list
 * guarantees it), so — unlike resolvePersonalnummer — this can never
 * fail to resolve for a candidate that itself resolved successfully via
 * getZvooveCandidate. Kept async and shaped identically to
 * resolvePersonalnummer purely so both are interchangeable at a call
 * site that picks one based on the workflow, not the data.
 */
export async function resolvePersonalnummerFromCandidateId(
  candidate: ZvooveCandidate,
): Promise<PersonalnummerResolution> {
  return { resolved: true, personalnummer: String(candidate.id) };
}

/**
 * The single, isolated boundary that decides a candidate's business
 * Personalnummer. Nothing outside this function may ever read
 * `candidate.id` (the Zvoove API resource id) and treat it as the
 * Personalnummer — T3 established that any observed equality between
 * the two is coincidental on tested records, never a documented
 * contract, and T7 confirmed directly against the actual OpenAPI spec
 * ("Temp staffing germany.json", CandidateDetailsV3Response) that
 * `externalPayrollEmployeeNumber` — not `id` — is the field the API
 * itself designates for this purpose ("External payroll system
 * employee number for the candidate"). Every caller of this function
 * must remain correct regardless of whether `id` and
 * `externalPayrollEmployeeNumber` happen to coincide for any given
 * candidate.
 *
 * Resolution is exclusively from `candidate.externalPayrollEmployeeNumber`:
 *   - present and a valid integer (already guaranteed by
 *     zvooveCandidateSchema's own `z.number().int()` — a non-integer or
 *     wrong-typed value fails candidate response validation before this
 *     function is ever called, never reaching here as a value to
 *     reject) -> resolved, normalized to its decimal string form.
 *   - absent or `null` (both valid per the spec — the field is not in
 *     `required`) -> `{ resolved: false }`, never a fallback to `id`.
 *
 * Never derives a value from `candidate.id`, makes no additional Zvoove
 * call, and persists nothing — a caller that receives
 * `{ resolved: false }` must leave the candidate in (or move it to)
 * `personalnummer_unresolved` and never invent an identity.
 */
export async function resolvePersonalnummer(
  candidate: ZvooveCandidate,
): Promise<PersonalnummerResolution> {
  const externalPayrollEmployeeNumber = candidate.externalPayrollEmployeeNumber;

  if (externalPayrollEmployeeNumber === null || externalPayrollEmployeeNumber === undefined) {
    return { resolved: false };
  }

  return { resolved: true, personalnummer: String(externalPayrollEmployeeNumber) };
}
