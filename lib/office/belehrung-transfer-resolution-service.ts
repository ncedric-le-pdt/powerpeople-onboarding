import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import type { BelehrungTransferKind } from "@/lib/office/belehrungen-types";

export type ResolveTransferErrorResult = "resolved" | "not_resolvable" | "not_found" | "forbidden" | "invalid" | "error";

/**
 * Closes one transfer error by hand (migration 20261206095000). The caller has already checked the role; the
 * database checks it again (Administrator, selected branch) and answers with one code for an unknown record,
 * another branch's record and an actor outside the branch. Never returns raw error text.
 */
export async function resolveBelehrungTransferError(input: {
  kind: BelehrungTransferKind;
  exportId: string;
  reason: string;
  userId: string;
  branch: Branch;
}): Promise<ResolveTransferErrorResult> {
  const { data, error } = await createAdminClient().rpc("office_resolve_belehrung_transfer_error", {
    p_kind: input.kind,
    p_export_id: input.exportId,
    p_reason: input.reason,
    p_office_user_id: input.userId,
    p_office_branch: input.branch,
  });
  if (error) {
    if (error.code === "42501") return "forbidden";
    if (error.code === "P0002") return "not_found";
    if (error.code === "P0004") return "invalid";
    console.error("Failed to resolve Belehrung transfer error", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const rows = data as { outcome: string }[] | null;
  const outcome = rows?.length === 1 ? rows[0].outcome : null;
  if (outcome === "resolved") return "resolved";
  if (outcome === "not_resolvable") return "not_resolvable";
  console.error("Failed to resolve Belehrung transfer error", { code: "UNEXPECTED_RESPONSE_SHAPE" });
  return "error";
}

export type BelehrungTransferResolution = {
  kind: BelehrungTransferKind;
  training: "sicherheit" | "folgebelehrung" | null;
  previousStatus: string;
  previousErrorCode: string | null;
  reason: string;
  resolvedAt: string;
  /** The Administrator's account id (names are not read here: no function outside the authorization helpers reads office_users). */
  resolvedBy: string | null;
};

type ResolutionRow = {
  kind: BelehrungTransferKind;
  training: BelehrungTransferResolution["training"];
  previous_status: string;
  previous_error_code: string | null;
  reason: string;
  resolved_at: string;
  resolved_by: string | null;
};

/** Resolutions of one applicant (Belehrungen detail page). null = could not be loaded; [] = none. */
export async function listBelehrungTransferResolutions(
  applicantId: string,
  branch: Branch,
): Promise<BelehrungTransferResolution[] | null> {
  const { data, error } = await createAdminClient().rpc("office_list_belehrung_transfer_resolutions", {
    p_applicant_id: applicantId,
    p_office_branch: branch,
  });
  if (error || !Array.isArray(data)) {
    console.error("Failed to list Belehrung transfer resolutions", { code: error?.code ?? "UNEXPECTED_RESPONSE_SHAPE" });
    return null;
  }
  return (data as ResolutionRow[]).map((r) => ({
    kind: r.kind,
    training: r.training,
    previousStatus: r.previous_status,
    previousErrorCode: r.previous_error_code,
    reason: r.reason,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
  }));
}
