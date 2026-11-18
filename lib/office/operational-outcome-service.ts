import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

export type OperationalOutcome = "nicht_angetreten" | "manuell_erledigt";

export type OperationalState = {
  /** "active" when no outcome has been set. */
  outcome: "active" | OperationalOutcome;
  decidedAt: string | null;
  canMarkNichtAngetreten: boolean;
  canMarkManuellErledigt: boolean;
};

export type SetOperationalOutcomeResult =
  | "set"
  | "already_set"
  | "outcome_conflict"
  | "not_eligible"
  | "export_in_flight"
  | "not_found";

const SET_RESULTS = new Set<string>(["set", "already_set", "outcome_conflict", "not_eligible", "export_in_flight"]);

const INACTIVE_STATE: OperationalState = {
  outcome: "active",
  decidedAt: null,
  canMarkNichtAngetreten: false,
  canMarkManuellErledigt: false,
};

/**
 * Operational outcome + eligibility for applicant rows. Eligibility is
 * computed in PostgreSQL by the same rules the setter enforces. Applicants
 * outside the Office branch are simply absent (inactive state, no actions).
 * Throws on infrastructure failure — never "nobody is eligible".
 */
export async function loadOperationalStates(
  applicantIds: string[],
  officeBranch: Branch,
): Promise<Map<string, OperationalState>> {
  const result = new Map<string, OperationalState>();
  if (applicantIds.length === 0) return result;

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_operational_states", {
    p_applicant_ids: applicantIds,
    p_office_branch: officeBranch,
  });
  if (error) {
    console.error("Failed to load operational states", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load operational states");
  }
  for (const row of (data ?? []) as {
    applicant_id: string;
    operational_outcome: OperationalState["outcome"];
    decided_at: string | null;
    can_mark_nicht_angetreten: boolean;
    can_mark_manuell_erledigt: boolean;
  }[]) {
    result.set(row.applicant_id, {
      outcome: row.operational_outcome,
      decidedAt: row.decided_at,
      canMarkNichtAngetreten: row.can_mark_nicht_angetreten === true,
      canMarkManuellErledigt: row.can_mark_manuell_erledigt === true,
    });
  }
  return result;
}

export function operationalStateOrDefault(states: Map<string, OperationalState>, id: string): OperationalState {
  return states.get(id) ?? INACTIVE_STATE;
}

export async function setApplicantOperationalOutcome(
  applicantId: string,
  outcome: OperationalOutcome,
  reason: string | null,
  officeUserId: string,
  officeBranch: Branch,
): Promise<SetOperationalOutcomeResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_set_applicant_operational_outcome", {
    p_applicant_id: applicantId,
    p_outcome: outcome,
    p_reason: reason,
    p_office_user_id: officeUserId,
    p_office_branch: officeBranch,
  });
  if (error) {
    if (error.code === "P0002") return "not_found";
    console.error("Failed to set operational outcome", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to set operational outcome");
  }
  const row = (data as { outcome: string }[] | null)?.[0];
  if (!row || !SET_RESULTS.has(row.outcome)) {
    console.error("Failed to set operational outcome", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to set operational outcome");
  }
  return row.outcome as SetOperationalOutcomeResult;
}
