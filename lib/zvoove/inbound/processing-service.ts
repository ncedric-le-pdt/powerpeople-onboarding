import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveCandidate } from "../candidate-service";

export type ProcessCandidateOutcome =
  | { outcome: "not_claimable" }
  | { outcome: "processing_failed"; errorCode: string }
  | { outcome: "office_unmapped"; officeId: number }
  | { outcome: "personalnummer_unresolved"; officeId: number }
  | { outcome: "claim_lost" };

type InboundCandidateRow = {
  id: string;
  zvoove_resource_id: string;
  claim_token: string;
};

/**
 * Claims and classifies one durable inbound work item:
 *   claim -> fetch candidate detail (T2's getZvooveCandidate) ->
 *   classify office mapping -> finalize.
 *
 * Stops honestly at `personalnummer_unresolved` once the office is
 * mapped — no Personalnummer source exists today (per T3), so this
 * function never invents one, and never creates an applicant,
 * applicant_profiles row, or zvoove_links row. That is T5's
 * responsibility, once a legitimate resolution mechanism is
 * authorized.
 *
 * Never throws on an ordinary failure — every branch finalizes the
 * claimed row into a durable, retryable status instead. `claim_lost`
 * means this worker's fencing token was superseded (by a stale-claim
 * reclaim) between claiming and finalizing — its result is discarded;
 * the row remains correctly owned by whichever worker holds the
 * current token.
 */
export async function processZvooveInboundCandidate(inboundCandidateId: string): Promise<ProcessCandidateOutcome> {
  const supabase = createAdminClient();

  const { data: claimRows, error: claimError } = await supabase.rpc("zvoove_inbound_claim_candidate", {
    p_id: inboundCandidateId,
  });

  if (claimError) {
    console.error("zvoove_inbound_claim_candidate_failed", { code: claimError.code ?? "UNKNOWN" });
    return { outcome: "not_claimable" };
  }

  const claimed = (claimRows as InboundCandidateRow[] | null)?.[0];
  if (!claimed) {
    return { outcome: "not_claimable" };
  }

  const candidateResult = await getZvooveCandidate(claimed.zvoove_resource_id);

  if (!candidateResult.success) {
    const finalized = await finalize(
      supabase,
      claimed.id,
      claimed.claim_token,
      "processing_failed",
      null,
      candidateResult.error.code,
    );
    return finalized ? { outcome: "processing_failed", errorCode: candidateResult.error.code } : { outcome: "claim_lost" };
  }

  const officeId = candidateResult.candidate.officeId;

  const { data: branchRows, error: branchError } = await supabase
    .from("zvoove_office_branches")
    .select("branch")
    .eq("zvoove_office_id", officeId);

  if (branchError) {
    console.error("zvoove_inbound_branch_lookup_failed", { code: branchError.code ?? "UNKNOWN" });
    const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "processing_failed", officeId, "branch_lookup_failed");
    return finalized ? { outcome: "processing_failed", errorCode: "branch_lookup_failed" } : { outcome: "claim_lost" };
  }

  if (!branchRows || branchRows.length === 0) {
    const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "office_unmapped", officeId, "office_unmapped");
    return finalized ? { outcome: "office_unmapped", officeId } : { outcome: "claim_lost" };
  }

  // Office is mapped. No legitimate Personalnummer source exists today
  // (T3) — deliberately stop here rather than assuming
  // personalnummer := zvoove_resource_id.
  const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "personalnummer_unresolved", officeId, null);
  return finalized ? { outcome: "personalnummer_unresolved", officeId } : { outcome: "claim_lost" };
}

async function finalize(
  supabase: ReturnType<typeof createAdminClient>,
  id: string,
  claimToken: string,
  status: "processing_failed" | "office_unmapped" | "personalnummer_unresolved",
  officeId: number | null,
  errorCode: string | null,
): Promise<boolean> {
  const { error } = await supabase.rpc("zvoove_inbound_finalize_candidate", {
    p_id: id,
    p_claim_token: claimToken,
    p_status: status,
    p_zvoove_office_id: officeId,
    p_error_code: errorCode,
  });

  if (error) {
    if (error.code !== "P0002") {
      console.error("zvoove_inbound_finalize_candidate_failed", { code: error.code ?? "UNKNOWN" });
    }
    return false;
  }
  return true;
}

export type ProcessingPassSummary = {
  attempted: number;
  outcomes: Record<string, number>;
};

const DEFAULT_BATCH_LIMIT = 20;

/**
 * Processes up to `limit` pending (discovered/processing_failed)
 * inbound work items, one at a time. One candidate's failure — even an
 * unexpected exception — never stops the batch; every outcome
 * (including an unexpected error) is tallied and the pass continues.
 */
export async function runZvooveInboundProcessingPass(limit = DEFAULT_BATCH_LIMIT): Promise<ProcessingPassSummary> {
  const supabase = createAdminClient();

  const { data: rows, error } = await supabase
    .from("zvoove_inbound_candidates")
    .select("id")
    .in("status", ["discovered", "processing_failed"])
    .limit(limit);

  if (error) {
    console.error("zvoove_inbound_list_pending_failed", { code: error.code ?? "UNKNOWN" });
    return { attempted: 0, outcomes: {} };
  }

  const outcomes: Record<string, number> = {};
  let attempted = 0;

  for (const row of (rows as { id: string }[] | null) ?? []) {
    attempted += 1;
    let outcomeKey: string;
    try {
      const result = await processZvooveInboundCandidate(row.id);
      outcomeKey = result.outcome;
    } catch (err) {
      console.error("zvoove_inbound_process_candidate_unexpected_error", {
        message: err instanceof Error ? err.name : "UNKNOWN",
      });
      outcomeKey = "unexpected_error";
    }
    outcomes[outcomeKey] = (outcomes[outcomeKey] ?? 0) + 1;
  }

  return { attempted, outcomes };
}
