import "server-only";
import { getApplicantZvooveIdentityLink } from "./osh-export-rpc";
import { getZvooveEmployeeIdentityCore } from "./full-fetch";
import { logIdentityReadFailure } from "./identity-read-diagnostic";
import { resolvePersonalnummerIdentityCore, type ResolvedDocumentIdentity } from "./personalnummer-identity-resolver";

/**
 * Shared, VERIFIED applicant -> zvoove employee resolution for every exporter that writes to an employee
 * (OSH today, the Belehrungsnachweis later). A write target is returned only when the LIVE zvoove record
 * proves it belongs to this applicant:
 *
 *   - the stored Personalnummer is verified against the live record according to its recorded provenance
 *     (candidate id, or external payroll number): a present-but-different number is a conflict no name
 *     can override, and a record that carries no number is never verified;
 *   - the cached resource type is never trusted, not even "employee": the live record is always read, so a
 *     link that was corrected or points at somebody else's id cannot receive a write;
 *   - a candidate that has become an employee is recognized by the same-id, 404-only fallback of the
 *     existing resolver, and only once the converted record proves the same Personalnummer;
 *   - nothing is ever written back: the link cache is left to the Office-triggered export that owns it.
 *
 * Outcomes: employee (write allowed) | deferred (verified, still a candidate: wait, retry next run) |
 * blocked (identity cannot be established: closed reason, no write, needs a person) |
 * unavailable (no link, or a read failed: nothing decided, retry next run).
 */
export type IdentityBlockReason =
  | "identity_mismatch"
  | "identity_unverified"
  | "identity_name_match_unconfirmed"
  | "identity_unresolvable";

export type VerifiedEmployeeTarget =
  | {
      kind: "employee";
      id: string;
      /** The cached link said 'candidate' but the live record is an employee (confirmed by the independent payroll number). */
      convertedFromCandidate: boolean;
    }
  | { kind: "deferred" }
  | { kind: "blocked"; reason: IdentityBlockReason }
  | { kind: "unavailable" };

/**
 * Maps an unresolved identity to a closed outcome. Shared by every exporter that verifies a zvoove target:
 * conflicts and unverifiable records are blocked (needs a person); read failures decided nothing (retry).
 */
export function classifyIdentityFailure(
  identity: Extract<ResolvedDocumentIdentity, { resolved: false }>,
): { kind: "blocked"; reason: IdentityBlockReason } | { kind: "unavailable" } {
  switch (identity.errorCode) {
    case "personalnummer_mismatch":
    case "personalnummer_mismatch_after_fallback":
      return { kind: "blocked", reason: "identity_mismatch" };
    case "personalnummer_unverified":
      return { kind: "blocked", reason: "identity_unverified" };
    case "personalnummer_name_match_unconfirmed":
      return { kind: "blocked", reason: "identity_name_match_unconfirmed" };
    case "zvoove_identity_reconciliation_required":
      return { kind: "blocked", reason: "identity_unresolvable" };
    default:
      // zvoove_read_failed / zvoove_response_incompatible: transient, nothing was decided.
      logIdentityReadFailure(identity);
      return { kind: "unavailable" };
  }
}

export async function resolveVerifiedEmployee(applicantId: string): Promise<VerifiedEmployeeTarget> {
  const link = await getApplicantZvooveIdentityLink(applicantId);
  if (link === "error" || link === null) return { kind: "unavailable" };
  // A link that has not been resolved to a zvoove record yet cannot be an employee.
  if (!link.resourceId) return { kind: "deferred" };

  const identity = await resolvePersonalnummerIdentityCore(
    link.personalnummer,
    link.resourceType,
    link.resourceId,
    link.personalnummerSource,
  );

  if (!identity.resolved) return classifyIdentityFailure(identity);

  if (identity.resourceType !== "employee") return { kind: "deferred" };

  // A candidate that became an employee, with a Personalnummer taken from the candidate id: the same-id match
  // above only proves the link still points at the id it was created with. It does not prove the employee record
  // at that id belongs to this person, so the employee's OWN, independent payroll number must confirm it. Absent
  // = unverified, different = mismatch; either way nothing is written.
  const converted = link.resourceType === "candidate";
  if (converted && link.personalnummerSource === "candidate_id") {
    const live = await getZvooveEmployeeIdentityCore(identity.resourceId);
    if (!live.success) {
      if (live.error.code !== "not_found") return { kind: "unavailable" };
      return { kind: "blocked", reason: "identity_unresolvable" };
    }
    const payroll = live.identity.externalPayrollEmployeeNumber;
    if (payroll === null || payroll === undefined) return { kind: "blocked", reason: "identity_unverified" };
    if (String(payroll) !== link.personalnummer) return { kind: "blocked", reason: "identity_mismatch" };
  }
  return { kind: "employee", id: identity.resourceId, convertedFromCandidate: converted };
}
