import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ExportErrorCode, ExportFieldName } from "./errors";
import type { PersonalnummerSource } from "../personalnummer-source";

// Thin TypeScript wrappers over the three T9.1 database RPCs (Ticket
// T9.2). No business logic lives here — only the shape translation
// between Supabase's rpc() calling convention and this module's own
// typed results.

export type AcquiredExportClaim = {
  claimToken: string;
  attemptId: string;
  applicantId: string;
  personalnummer: string;
  resourceType: "candidate" | "employee";
  zvooveResourceId: string | null;
  zvooveOfficeId: number;
  branch: string;
  personalnummerSource: PersonalnummerSource;
  /**
   * Local clock reading (ms) taken when the claim was acquired. The claim
   * goes stale after 5 minutes (zvoove_export_claim_staleness_threshold),
   * so long-running phases use this to stay inside that lifetime.
   */
  acquiredAtMs?: number;
};

// "full": applicant/profile export (workflow export_ready). "documents_only":
// later, explicit document transfer for an already exported applicant.
export type ExportScope = "full" | "documents_only";

export type AcquireExportClaimResult =
  | { outcome: "acquired"; claim: AcquiredExportClaim }
  | { outcome: "concurrent_export" }
  | { outcome: "denied"; errorCode: ExportErrorCode };

type AcquireClaimRow = {
  export_claim_token: string;
  export_attempt_id: string;
  applicant_id: string;
  personalnummer: string;
  resource_type: string;
  zvoove_resource_id: string | null;
  zvoove_office_id: number;
  branch: string;
  personalnummer_source: string;
};

/**
 * P0002 covers three distinct conditions on the RPC side (nonexistent
 * applicant, wrong branch, missing zvoove_links row) — deliberately
 * conflated there to avoid an existence oracle, and NOT distinguished
 * here either; every P0002 maps to the neutral "export_not_available",
 * which asserts only "this export cannot proceed" and never claims to
 * know which of the three protected conditions applied (a code like
 * "applicant_not_found" would overstate that — it specifically implies
 * non-existence, which may not be the true condition). P0003
 * (workflow not export_ready for a full export / not exported for a documents-only export) maps to "applicant_not_exportable". Anything else
 * (P0004 invalid input, P0005 internal invariant violation, or a raw FK
 * violation on a malformed p_office_user_id) is a genuine caller/
 * internal bug, not a normal business rejection — mapped to
 * "unexpected_error".
 */
export async function acquireExportClaim(
  applicantId: string,
  officeBranch: string,
  officeUserId: string,
  scope: ExportScope = "full",
): Promise<AcquireExportClaimResult> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("zvoove_export_acquire_claim", {
    p_applicant_id: applicantId,
    p_office_branch: officeBranch,
    p_office_user_id: officeUserId,
    p_scope: scope,
  });

  if (error) {
    if (error.code === "P0002") {
      return { outcome: "denied", errorCode: "export_not_available" };
    }
    if (error.code === "P0003") {
      return { outcome: "denied", errorCode: "applicant_not_exportable" };
    }
    console.error("zvoove_export_acquire_claim_failed", { code: error.code ?? "UNKNOWN" });
    return { outcome: "denied", errorCode: "unexpected_error" };
  }

  const row = (data as AcquireClaimRow[] | null)?.[0];
  if (!row) {
    return { outcome: "concurrent_export" };
  }

  if (row.resource_type !== "candidate" && row.resource_type !== "employee") {
    return { outcome: "denied", errorCode: "unsupported_resource_type" };
  }

  if (
    row.personalnummer_source !== "external_payroll_employee_number" &&
    row.personalnummer_source !== "candidate_id"
  ) {
    console.error("zvoove_export_acquire_claim_unexpected_personalnummer_source", {});
    return { outcome: "denied", errorCode: "unexpected_error" };
  }

  return {
    outcome: "acquired",
    claim: {
      claimToken: row.export_claim_token,
      attemptId: row.export_attempt_id,
      applicantId: row.applicant_id,
      personalnummer: row.personalnummer,
      resourceType: row.resource_type,
      zvooveResourceId: row.zvoove_resource_id,
      zvooveOfficeId: row.zvoove_office_id,
      branch: row.branch,
      personalnummerSource: row.personalnummer_source,
      acquiredAtMs: Date.now(),
    },
  };
}

export async function reconcileExportLink(
  applicantId: string,
  claimToken: string,
  resourceType: "candidate" | "employee",
  zvooveResourceId: string,
): Promise<{ reconciled: true } | { reconciled: false }> {
  const supabase = createAdminClient();
  const { error } = await supabase.rpc("zvoove_export_reconcile_link_resource", {
    p_applicant_id: applicantId,
    p_claim_token: claimToken,
    p_resource_type: resourceType,
    p_zvoove_resource_id: zvooveResourceId,
  });

  if (error) {
    if (error.code !== "P0002") {
      console.error("zvoove_export_reconcile_link_resource_failed", { code: error.code ?? "UNKNOWN" });
    }
    return { reconciled: false };
  }
  return { reconciled: true };
}

export type FinalizeExportAttemptInput = {
  claimToken: string;
  status: "success" | "already_current" | "verification_failed" | "failed" | "partial_success";
  errorCode?: ExportErrorCode;
  attemptedFields?: ExportFieldName[];
  resolvedResourceType?: "candidate" | "employee";
  resolvedResourceId?: string;
};

export async function finalizeExportAttempt(
  input: FinalizeExportAttemptInput,
): Promise<{ finalized: true } | { finalized: false }> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("zvoove_export_finalize_attempt", {
    p_claim_token: input.claimToken,
    p_status: input.status,
    p_error_code: input.errorCode ?? null,
    p_attempted_fields: input.attemptedFields ?? [],
    p_resolved_resource_type: input.resolvedResourceType ?? null,
    p_resolved_resource_id: input.resolvedResourceId ?? null,
  });

  if (error) {
    if (error.code !== "P0002") {
      console.error("zvoove_export_finalize_attempt_failed", { code: error.code ?? "UNKNOWN" });
    }
    return { finalized: false };
  }

  const row = (data as { id: string }[] | null)?.[0];
  return row ? { finalized: true } : { finalized: false };
}
