/**
 * Which live Zvoove field a zvoove_links row's stored `personalnummer`
 * must be verified against on export. Two coexisting, explicitly-chosen
 * conventions (Ticket 1) — never inferred from numeric equality:
 *
 *   - "external_payroll_employee_number": the legacy/default
 *     convention used by changelog-driven and administrative imports
 *     (see personalnummer-resolver.ts's own resolvePersonalnummer).
 *   - "candidate_id": the Cockpit -> Transfer -> Applicant workflow,
 *     where Zvoove's own UI displays the candidate's `id` as the
 *     Personalnummer at the moment of transfer, before
 *     externalPayrollEmployeeNumber is ever populated.
 *
 * Shared between lib/zvoove/inbound (which sets it at import time) and
 * lib/zvoove/outbound (which reads it back to select the correct
 * verification field) so both sides stay in lockstep with the same
 * two literal values the database's own CHECK constraint enforces.
 */
export type PersonalnummerSource = "external_payroll_employee_number" | "candidate_id";
