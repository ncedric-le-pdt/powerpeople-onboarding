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
};

const COLUMNS =
  "id, applicant_id, training, valid_from, valid_to, status, osh_type, osh_key, zvoove_employee_id, zvoove_osh_id, attempts";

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

/** Rows the job may work on now: pending, or failed with attempts left. */
export async function listClaimableOshExports(maxAttempts: number, limit: number): Promise<OshExportRow[] | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_osh_exports")
    .select(COLUMNS)
    .or(`status.eq.pending,and(status.eq.failed,attempts.lt.${maxAttempts})`)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) {
    console.error("list_claimable_osh_exports_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return ((data ?? []) as LedgerRow[]).map(mapRow);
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
