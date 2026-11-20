import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { BelehrungTraining } from "./osh-mapping";
import type { OshType } from "../schemas/osh";

// Thin wrappers over the belehrung_osh_exports ledger functions (migration 20261119210000). No business
// logic and never a raw error text: shape translation only.

export type OshExportStatus = "pending" | "in_flight" | "exported" | "failed" | "reconciliation_required";

export type OshExportRow = {
  id: string;
  applicantId: string;
  training: BelehrungTraining;
  validFrom: string;
  validTo: string;
  status: OshExportStatus;
  oshType: OshType | null;
  oshKey: string | null;
  zvooveEmployeeId: string | null;
  zvooveOshId: number | null;
  attempts: number;
  blockReason: string | null;
};

type LedgerRow = {
  id: string;
  applicant_id: string;
  training: string;
  valid_from: string;
  valid_to: string;
  status: string;
  osh_type: string | null;
  osh_key: string | null;
  zvoove_employee_id: string | null;
  zvoove_osh_id: number | null;
  attempts: number;
  block_reason: string | null;
};

const COLUMNS =
  "id, applicant_id, training, valid_from, valid_to, status, osh_type, osh_key, zvoove_employee_id, zvoove_osh_id, attempts, block_reason";

function mapRow(r: LedgerRow): OshExportRow {
  return {
    id: r.id,
    applicantId: r.applicant_id,
    training: r.training as BelehrungTraining,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    status: r.status as OshExportStatus,
    oshType: r.osh_type as OshType | null,
    oshKey: r.osh_key,
    zvooveEmployeeId: r.zvoove_employee_id,
    zvooveOshId: r.zvoove_osh_id,
    attempts: r.attempts,
    blockReason: r.block_reason,
  };
}

async function count(fn: string, args: Record<string, unknown>): Promise<number | "error"> {
  const { data, error } = await createAdminClient().rpc(fn, args);
  if (error) {
    console.error(`${fn}_failed`, { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return typeof data === "number" ? data : 0;
}

export const enqueueOshExports = () => count("internal_belehrung_osh_enqueue", {});
export const sweepStaleOshExports = (staleMinutes: number) =>
  count("internal_belehrung_osh_sweep_stale", { p_stale_minutes: staleMinutes });

/**
 * Rows the job may examine now: pending, or failed with attempts left whose backoff (next_attempt_at) has passed.
 * Fair rotation: rows not yet examined come first, then the least recently examined, then the oldest. A waiting
 * row that was examined therefore moves behind the rest, so it cannot starve rows further back in the queue.
 */
export async function listClaimableOshExports(
  maxAttempts: number,
  limit: number,
  now: Date = new Date(),
): Promise<OshExportRow[] | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_osh_exports")
    .select(COLUMNS)
    .or(
      `status.eq.pending,and(status.eq.failed,attempts.lt.${maxAttempts},or(next_attempt_at.is.null,next_attempt_at.lte.${now.toISOString()}))`,
    )
    .order("last_checked_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) {
    console.error("list_claimable_osh_exports_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return ((data ?? []) as LedgerRow[]).map(mapRow);
}

/** Records that these waiting rows were examined (no write attempted), for the fair rotation. Never throws. */
export async function markOshChecked(exportIds: string[]): Promise<void> {
  if (exportIds.length === 0) return;
  const { error } = await createAdminClient().rpc("internal_belehrung_osh_mark_checked", { p_export_ids: exportIds });
  if (error) console.error("internal_belehrung_osh_mark_checked_failed", { code: error.code ?? "UNKNOWN" });
}

/**
 * After the live identity check proved the applicant is an employee, correct the cached link (candidate ->
 * employee only, same resource id, only while no Office export holds the link's claim). Best effort: the export
 * never depends on it. Returns true when the cache changed.
 */
export async function syncLinkToEmployee(applicantId: string, zvooveResourceId: string): Promise<boolean> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_osh_sync_link_employee", {
    p_applicant_id: applicantId,
    p_zvoove_resource_id: zvooveResourceId,
  });
  if (error) {
    console.error("internal_belehrung_osh_sync_link_employee_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return data === true;
}

export async function listReconciliationOshExports(limit: number): Promise<OshExportRow[] | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_osh_exports")
    .select(COLUMNS)
    .eq("status", "reconciliation_required")
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error) {
    console.error("list_reconciliation_osh_exports_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return ((data ?? []) as LedgerRow[]).map(mapRow);
}

export type OshLink = { resourceType: "candidate" | "employee"; resourceId: string | null };

/** The applicant's cached zvoove link (null = no link). "error" fails closed. */
export async function getApplicantZvooveLink(applicantId: string): Promise<OshLink | null | "error"> {
  const { data, error } = await createAdminClient()
    .from("zvoove_links")
    .select("resource_type, zvoove_resource_id")
    .eq("applicant_id", applicantId)
    .maybeSingle();
  if (error) {
    console.error("osh_export_link_read_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return data ? { resourceType: data.resource_type as OshLink["resourceType"], resourceId: data.zvoove_resource_id } : null;
}

export type IdentityLink = {
  personalnummer: string;
  personalnummerSource: "external_payroll_employee_number" | "candidate_id";
  resourceType: "candidate" | "employee";
  resourceId: string | null;
};

/**
 * The applicant's link INCLUDING the stored Personalnummer and its provenance, for identity verification
 * only (the Personalnummer is never logged or returned to a browser). null = no link; "error" fails closed.
 */
export async function getApplicantZvooveIdentityLink(applicantId: string): Promise<IdentityLink | null | "error"> {
  const admin = createAdminClient();
  const [linkResult, sourceResult] = await Promise.all([
    admin.rpc("zvoove_get_link_by_applicant", { p_applicant_id: applicantId }),
    admin.from("zvoove_links").select("personalnummer_source").eq("applicant_id", applicantId).maybeSingle(),
  ]);
  if (linkResult.error || sourceResult.error) {
    console.error("osh_export_identity_link_read_failed", { code: linkResult.error?.code ?? sourceResult.error?.code ?? "UNKNOWN" });
    return "error";
  }
  const row = (linkResult.data as { personalnummer: string; resource_type: string; zvoove_resource_id: string | null }[] | null)?.[0];
  if (!row) return null;
  const source = sourceResult.data?.personalnummer_source;
  if (source !== "external_payroll_employee_number" && source !== "candidate_id") return "error";
  return {
    personalnummer: row.personalnummer,
    personalnummerSource: source,
    resourceType: row.resource_type as IdentityLink["resourceType"],
    resourceId: row.zvoove_resource_id,
  };
}

export type ClaimedOshExport = { claimToken: string };

export async function claimOshExport(input: {
  exportId: string;
  oshType: OshType;
  oshKey: string;
  zvooveEmployeeId: string;
  requestFingerprint: string;
  maxAttempts: number;
}): Promise<ClaimedOshExport | null | "error"> {
  const { data, error } = await createAdminClient().rpc("internal_belehrung_osh_claim", {
    p_export_id: input.exportId,
    p_osh_type: input.oshType,
    p_osh_key: input.oshKey,
    p_zvoove_employee_id: input.zvooveEmployeeId,
    p_request_fingerprint: input.requestFingerprint,
    p_max_attempts: input.maxAttempts,
  });
  if (error) {
    console.error("internal_belehrung_osh_claim_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const row = (data as { claim_token: string }[] | null)?.[0];
  return row ? { claimToken: row.claim_token } : null;
}

/** `claimToken: null` is the reconciliation path (reconciliation_required -> exported). Never throws. */
export async function finalizeOshExport(input: {
  exportId: string;
  claimToken: string | null;
  zvooveOshId: number;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_osh_finalize", {
    p_export_id: input.exportId,
    p_claim_token: input.claimToken,
    p_zvoove_osh_id: input.zvooveOshId,
  });
  if (error) {
    console.error("internal_belehrung_osh_finalize_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}

export async function failOshExport(input: {
  exportId: string;
  claimToken: string;
  status: "failed" | "reconciliation_required";
  errorCode: string;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_osh_fail", {
    p_export_id: input.exportId,
    p_claim_token: input.claimToken,
    p_status: input.status,
    p_error_code: input.errorCode,
  });
  if (error) {
    console.error("internal_belehrung_osh_fail_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}


// ---- PR C: persistent identity-block reason and the Office manual controls (migration 20261120150000) ----

export type OshBlockReason = "identity_mismatch" | "identity_unverified" | "identity_name_match_unconfirmed" | "identity_unresolvable";

/** Records why a waiting row is not written (closed reason, no personal data). Never throws. */
export async function noteOshBlock(exportId: string, reason: OshBlockReason): Promise<void> {
  const { error } = await createAdminClient().rpc("internal_belehrung_osh_note_block", { p_export_id: exportId, p_reason: reason });
  if (error) console.error("internal_belehrung_osh_note_block_failed", { code: error.code ?? "UNKNOWN" });
}

export async function clearOshBlock(exportId: string): Promise<void> {
  const { error } = await createAdminClient().rpc("internal_belehrung_osh_clear_block", { p_export_id: exportId });
  if (error) console.error("internal_belehrung_osh_clear_block_failed", { code: error.code ?? "UNKNOWN" });
}

/** Ledger rows by id (service role). Authorization is done separately, by branch. */
export async function listOshExportsByIds(ids: string[]): Promise<OshExportRow[] | "error"> {
  if (ids.length === 0) return [];
  const { data, error } = await createAdminClient().from("belehrung_osh_exports").select(COLUMNS).in("id", ids);
  if (error) {
    console.error("list_osh_exports_by_ids_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return ((data ?? []) as LedgerRow[]).map(mapRow);
}

/** The subset of the given ledger ids that belongs to the branch (via its confirmed exports). */
export async function authorizeOshExportIds(branch: string, ids: string[]): Promise<Set<string> | "error"> {
  const { data, error } = await createAdminClient().rpc("office_authorize_belehrung_osh_exports", { p_office_branch: branch, p_export_ids: ids });
  if (error) {
    console.error("office_authorize_osh_exports_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return new Set(((data ?? []) as { export_id: string }[]).map((r) => r.export_id));
}

export type OshManualAction = "export" | "reconcile";

export async function recordOshManualEvent(input: {
  batchId: string;
  exportId: string;
  branch: string;
  actorOfficeUserId: string;
  action: OshManualAction;
  outcome: string;
}): Promise<boolean> {
  const { error } = await createAdminClient().rpc("internal_belehrung_osh_record_manual_event", {
    p_batch_id: input.batchId,
    p_export_id: input.exportId,
    p_branch: input.branch,
    p_actor_office_user_id: input.actorOfficeUserId,
    p_action: input.action,
    p_outcome: input.outcome,
  });
  if (error) {
    console.error("internal_belehrung_osh_record_manual_event_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}

export type OfficeOshListRow = {
  exportId: string;
  applicantId: string;
  firstName: string | null;
  lastName: string | null;
  personalnummer: string;
  training: BelehrungTraining;
  status: OshExportStatus;
  validFrom: string;
  validTo: string;
  attempts: number;
  lastErrorCode: string | null;
  blockReason: OshBlockReason | null;
  zvooveResourceType: "candidate" | "employee" | null;
};

export async function listOfficeOshExports(branch: string): Promise<OfficeOshListRow[] | "error"> {
  const { data, error } = await createAdminClient().rpc("office_list_belehrung_osh_exports", { p_office_branch: branch });
  if (error) {
    console.error("office_list_osh_exports_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  type Row = {
    export_id: string; applicant_id: string; first_name: string | null; last_name: string | null; personalnummer: string;
    training: string; status: string; valid_from: string; valid_to: string; attempts: number;
    last_error_code: string | null; block_reason: string | null; zvoove_resource_type: string | null;
  };
  return ((data ?? []) as Row[]).map((r) => ({
    exportId: r.export_id, applicantId: r.applicant_id, firstName: r.first_name, lastName: r.last_name,
    personalnummer: r.personalnummer, training: r.training as BelehrungTraining, status: r.status as OshExportStatus,
    validFrom: r.valid_from, validTo: r.valid_to, attempts: r.attempts, lastErrorCode: r.last_error_code,
    blockReason: r.block_reason as OshBlockReason | null, zvooveResourceType: r.zvoove_resource_type as OfficeOshListRow["zvooveResourceType"],
  }));
}
