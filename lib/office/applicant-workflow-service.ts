import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE = "Die Aktion konnte nicht durchgeführt werden. Bitte versuchen Sie es erneut.";
const STALE_STATE_ERROR_MESSAGE =
  "Dieser Prüfstatus hat sich zwischenzeitlich geändert. Bitte laden Sie die Seite neu.";
const REQUIRED_DOCUMENTS_NOT_VERIFIED_MESSAGE =
  "Es müssen zunächst alle erforderlichen Dokumente geprüft und bestätigt werden, bevor der Bewerber als exportbereit markiert werden kann.";
const INVALID_REASON_ERROR_MESSAGE = "Bitte geben Sie einen gültigen Rückfragegrund an.";

const MAX_CLARIFICATION_REASON_LENGTH = 2000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** The full state set, including 'new' and 'exported' — neither is ever a client-requested transition target (submit_applicant_onboarding sets 'new'; office_record_applicant_export sets 'exported' automatically on a successful export). */
export type OfficeWorkflowStatus =
  | "new"
  | "missing_info_requested"
  | "supplied"
  | "export_ready"
  | "exported";

/** Every state a Server Action may ask office_transition_applicant_workflow to move *to* — never 'new' (only submit_applicant_onboarding sets it) or 'exported' (only office_record_applicant_export sets it, automatically, on a successful export). */
export type OfficeWorkflowTargetStatus = Exclude<OfficeWorkflowStatus, "new" | "exported">;

export type OfficeApplicantWorkflow = {
  status: OfficeWorkflowStatus;
  clarificationReason: string | null;
  lastChangedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OfficeWorkflowEvent = {
  eventId: string;
  fromStatus: OfficeWorkflowStatus | null;
  toStatus: OfficeWorkflowStatus;
  changedBy: string | null;
  reason: string | null;
  createdAt: string;
};

/**
 * The workflow state a successful transition has committed, known without
 * a second read: office_transition_applicant_workflow sets status to the
 * target, and only a transition into missing_info_requested writes a
 * clarification reason (the trimmed reason passed in). Every other
 * transition leaves the stored reason untouched, so
 * newClarificationReason is null there, meaning "unchanged", not
 * "cleared". The Office UI renders this immediately from the action
 * result instead of depending on a router refresh to show it.
 */
export type OfficeTransitionedWorkflowState = {
  status: OfficeWorkflowTargetStatus;
  newClarificationReason: string | null;
};

export type OfficeWorkflowMutationResult =
  | { success: true; workflow: OfficeTransitionedWorkflowState }
  | { success: false; error: string };

type OfficeGetApplicantWorkflowRpcRow = {
  status: OfficeWorkflowStatus;
  clarification_reason: string | null;
  last_changed_by: string | null;
  created_at: string;
  updated_at: string;
};

type OfficeGetApplicantWorkflowHistoryRpcRow = {
  event_id: string;
  from_status: OfficeWorkflowStatus | null;
  to_status: OfficeWorkflowStatus;
  changed_by: string | null;
  reason: string | null;
  created_at: string;
};

/**
 * Maps a Postgrest/RPC error to a fixed, generic, German client-facing
 * message — never the raw error.message or error.code. P0003 (state
 * conflict — the applicant is no longer in an active review state, or
 * the requested transition isn't valid from the current one) gets its
 * own message because "reload the page" is genuinely actionable
 * feedback; P0006 (Ticket T11 — the required-document gate on the
 * export_ready transition specifically) gets its own distinct, actually-
 * actionable message rather than falling into the generic P0003 "reload
 * the page" bucket, since reloading fixes nothing here; everything else
 * (including P0002 "workflow/applicant not found", which a browser-
 * supplied id should never legitimately trigger) collapses to one
 * generic message, matching document-review-service.ts's mapMutationError.
 */
function mapMutationError(code: string | undefined): string {
  if (code === "P0003") {
    return STALE_STATE_ERROR_MESSAGE;
  }
  if (code === "P0006") {
    return REQUIRED_DOCUMENTS_NOT_VERIFIED_MESSAGE;
  }
  return GENERIC_ERROR_MESSAGE;
}

/**
 * Loads the current Office workflow state for one applicant via
 * office_get_applicant_workflow (SECURITY DEFINER, service_role-only).
 * Returns null for an applicant with no workflow row yet — a normal,
 * expected outcome for any applicant still 'in_progress' (the workflow
 * only starts at submission; see the migration's own header comment),
 * never an error. Any RPC error (including the applicant-not-found
 * P0002, which the page's own upstream getOfficeApplicantDetail() call
 * has already ruled out by the time this is called) throws a generic
 * Error, matching getOfficeApplicantDocumentHistory's own posture.
 */
export async function getOfficeApplicantWorkflow(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeApplicantWorkflow | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_workflow", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office applicant workflow", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load office applicant workflow");
  }

  const rows = (data ?? []) as OfficeGetApplicantWorkflowRpcRow[];
  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    status: row.status,
    clarificationReason: row.clarification_reason,
    lastChangedBy: row.last_changed_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Loads the full transition history for one applicant via
 * office_get_applicant_workflow_history, oldest first. Empty array for
 * an applicant with no workflow yet — not an error, same posture as
 * getOfficeApplicantWorkflow above.
 */
export async function getOfficeApplicantWorkflowHistory(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeWorkflowEvent[]> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("office_get_applicant_workflow_history", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to load office applicant workflow history", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load office applicant workflow history");
  }

  const rows = (data ?? []) as OfficeGetApplicantWorkflowHistoryRpcRow[];
  return rows.map((row) => ({
    eventId: row.event_id,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    changedBy: row.changed_by,
    reason: row.reason,
    createdAt: row.created_at,
  }));
}

/**
 * Executes one Office workflow transition via
 * office_transition_applicant_workflow — the single RPC that owns the
 * entire allowed-transition matrix (see the migration's own header
 * comment for why one centralized RPC was chosen over one per
 * transition). officeUserId must already be the server-verified
 * caller's id (lib/office/session.ts's verifyOfficeSession()) — this
 * function trusts its caller on that exactly like
 * verifyOfficeDocument/rejectOfficeDocument do.
 *
 * clarificationReason is required, trimmed, and length-capped here as
 * user-facing feedback *before* the RPC call whenever targetStatus is
 * 'missing_info_requested' — the RPC itself re-validates the same rule
 * server-side regardless, so this is defense-in-depth, not the sole
 * guard. For every other target status the parameter is ignored (never
 * sent to the RPC), matching the RPC's own "only used when transitioning
 * into missing_info_requested" behavior.
 */
export async function transitionOfficeApplicantWorkflow(
  applicantId: string,
  officeUserId: string,
  targetStatus: OfficeWorkflowTargetStatus,
  officeBranch: Branch,
  clarificationReason?: string,
): Promise<OfficeWorkflowMutationResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(officeUserId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  let trimmedReason: string | null = null;
  if (targetStatus === "missing_info_requested") {
    trimmedReason = (clarificationReason ?? "").trim();
    if (trimmedReason === "" || trimmedReason.length > MAX_CLARIFICATION_REASON_LENGTH) {
      return { success: false, error: INVALID_REASON_ERROR_MESSAGE };
    }
  }

  const supabase = createAdminClient();
  const { error } = await supabase.rpc("office_transition_applicant_workflow", {
    p_applicant_id: applicantId,
    p_target_status: targetStatus,
    p_office_user_id: officeUserId,
    p_clarification_reason: trimmedReason,
    p_office_branch: officeBranch,
  });

  if (error) {
    console.error("Failed to transition office applicant workflow", { code: error.code ?? "UNKNOWN" });
    return { success: false, error: mapMutationError(error.code) };
  }

  return { success: true, workflow: { status: targetStatus, newClarificationReason: trimmedReason } };
}
