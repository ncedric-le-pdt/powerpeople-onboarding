import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveCandidate } from "../candidate-service";
import { validateZvooveImportFields } from "./import-validation";
import { resolvePersonalnummer, resolvePersonalnummerFromCandidateId } from "./personalnummer-resolver";
import { generateResumeTokenPlaceholderHash } from "./resume-token-placeholder";
import type { PersonalnummerSource } from "../personalnummer-source";

export type ProcessCandidateOutcome =
  | { outcome: "not_claimable" }
  | { outcome: "processing_failed"; errorCode: string }
  | { outcome: "candidate_not_found" }
  | { outcome: "office_unmapped"; officeId: number }
  | { outcome: "candidate_data_incomplete"; officeId: number }
  | { outcome: "email_missing"; officeId: number }
  | { outcome: "personalnummer_unresolved"; officeId: number }
  | { outcome: "identity_conflict"; officeId: number }
  | { outcome: "import_failed"; officeId: number; errorCode: string }
  | { outcome: "imported"; applicantId: string }
  | { outcome: "claim_lost" };

type InboundCandidateRow = {
  id: string;
  zvoove_resource_id: string;
  claim_token: string;
};

type FinalizeStatus =
  | "processing_failed"
  | "office_unmapped"
  | "candidate_data_incomplete"
  | "email_missing"
  | "personalnummer_unresolved"
  | "identity_conflict"
  | "import_failed";

/**
 * Claims and classifies one durable inbound work item:
 *   claim -> fetch candidate detail (T2's getZvooveCandidate, reused
 *   for the office check AND the import fields — no second GET) ->
 *   office mapping -> candidate-data validation -> Personalnummer
 *   resolver -> atomic import.
 *
 * Never invents a Personalnummer from `zvoove_resource_id` — a stopped
 * `personalnummer_unresolved` result is the honest, correct outcome
 * until a legitimate resolution mechanism exists (see
 * personalnummer-resolver.ts). Never throws on an ordinary failure —
 * every branch finalizes the claimed row into a durable, retryable
 * status instead. `claim_lost` means this worker's fencing token was
 * superseded between claiming and finalizing/importing — its result is
 * discarded; the row remains correctly owned by whichever worker holds
 * the current token.
 */
export async function processZvooveInboundCandidate(
  inboundCandidateId: string,
  personalnummerSource: PersonalnummerSource = "external_payroll_employee_number",
): Promise<ProcessCandidateOutcome> {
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
    // A 404 is the one candidate-GET failure that gets its own bounded,
    // atomically-fenced streak/threshold RPC (see the migration's own
    // header comment for why this is a dedicated RPC rather than a
    // parameter on the generic finalize call below). Every OTHER
    // failure code (timeout, network_error, rate_limited, server_error,
    // unauthorized, forbidden, invalid_response, unexpected_status)
    // proves neither that the candidate exists nor that it doesn't —
    // it finalizes exactly as it always has, through the unmodified
    // generic finalize RPC, and deliberately never touches the
    // not-found streak in either direction.
    if (candidateResult.error.code === "not_found") {
      return finalizeNotFound(supabase, claimed.id, claimed.claim_token);
    }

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

  // The GET succeeded — this is proof the candidate's Zvoove resource
  // currently exists, regardless of what happens in any of the several
  // downstream branches below (office mapping, field validation,
  // Personalnummer resolution, or import itself). Reset the not-found
  // streak exactly once here, rather than duplicating the reset at each
  // of those branches individually. If this fenced reset itself fails
  // (almost always because the claim was superseded in the moment
  // between claiming and the GET completing), nothing downstream should
  // be attempted with a claim_token that is no longer valid anyway.
  const resetOutcome = await resetNotFoundStreak(supabase, claimed.id, claimed.claim_token);
  if (resetOutcome === "claim_lost") {
    return { outcome: "claim_lost" };
  }

  const candidate = candidateResult.candidate;
  const officeId = candidate.officeId;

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

  // Office is mapped. Validate the approved import fields against this
  // same already-fetched candidate — no second Zvoove call. Phone no
  // longer blocks (Ticket 2–5); a missing/invalid email is its own
  // distinct, retryable outcome, never lumped in with a genuine data
  // problem.
  let validation = validateZvooveImportFields(candidate);

  // A Zvoove email always wins. Only when Zvoove still has no usable
  // email is an Office-entered correction (Ticket P1-C) applied — read
  // through a claim-fenced RPC, and validated by exactly the same rules
  // as a Zvoove-sourced email. The import RPC's own
  // applicants_email_normalized_key check still decides duplicates.
  if (!validation.valid && validation.reason === "email_missing") {
    const correction = await lookupEmailCorrection(supabase, claimed.id, claimed.claim_token);
    if (correction === "claim_lost") {
      return { outcome: "claim_lost" };
    }
    if (correction !== null) {
      validation = validateZvooveImportFields({ ...candidate, email: correction });
    }
  }

  if (!validation.valid) {
    if (validation.reason === "email_missing") {
      const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "email_missing", officeId, "email_missing");
      return finalized ? { outcome: "email_missing", officeId } : { outcome: "claim_lost" };
    }
    const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "candidate_data_incomplete", officeId, "candidate_data_incomplete");
    return finalized ? { outcome: "candidate_data_incomplete", officeId } : { outcome: "claim_lost" };
  }

  // Resolve the business Personalnummer. Which resolver runs is chosen
  // explicitly by the caller via personalnummerSource — never inferred
  // from the candidate data itself (see personalnummer-resolver.ts).
  const resolution =
    personalnummerSource === "candidate_id"
      ? await resolvePersonalnummerFromCandidateId(candidate)
      : await resolvePersonalnummer(candidate);
  if (!resolution.resolved) {
    const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "personalnummer_unresolved", officeId, null);
    return finalized ? { outcome: "personalnummer_unresolved", officeId } : { outcome: "claim_lost" };
  }

  // Atomic import. The placeholder resume token hash satisfies
  // applicants.resume_token_hash's NOT NULL + UNIQUE constraint only —
  // it is never a usable credential (see resume-token-placeholder.ts).
  const { data: importRows, error: importError } = await supabase.rpc("zvoove_inbound_import_candidate", {
    p_inbound_candidate_id: claimed.id,
    p_claim_token: claimed.claim_token,
    p_personalnummer: resolution.personalnummer,
    p_zvoove_resource_id: claimed.zvoove_resource_id,
    p_zvoove_office_id: officeId,
    p_first_name: validation.fields.firstName,
    p_last_name: validation.fields.lastName,
    p_email: validation.fields.email,
    p_phone: validation.fields.phone,
    p_resume_token_hash: generateResumeTokenPlaceholderHash(),
    p_personalnummer_source: personalnummerSource,
  });

  if (importError) {
    if (importError.code === "P0002") {
      // The claim was already superseded by the time the import
      // transaction's final fencing CAS ran — nothing was created
      // (the whole transaction rolled back). Discard silently.
      return { outcome: "claim_lost" };
    }

    if (importError.code === "P0003") {
      const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "identity_conflict", officeId, "identity_conflict");
      return finalized ? { outcome: "identity_conflict", officeId } : { outcome: "claim_lost" };
    }

    // Anything else (P0004/P0005/unrecognized) is an unexpected
    // failure, not a recognized business conflict — retryable, logged
    // loudly since this path should essentially never fire.
    console.error("zvoove_inbound_import_candidate_failed", { code: importError.code ?? "UNKNOWN" });
    const finalized = await finalize(supabase, claimed.id, claimed.claim_token, "import_failed", officeId, importError.code ?? "UNKNOWN");
    return finalized ? { outcome: "import_failed", officeId, errorCode: importError.code ?? "UNKNOWN" } : { outcome: "claim_lost" };
  }

  const imported = (importRows as { applicant_id: string }[] | null)?.[0];
  if (!imported) {
    // Should not happen if importError is null, but never assume.
    console.error("zvoove_inbound_import_candidate_empty_result", {});
    return { outcome: "claim_lost" };
  }

  return { outcome: "imported", applicantId: imported.applicant_id };
}

async function finalize(
  supabase: ReturnType<typeof createAdminClient>,
  id: string,
  claimToken: string,
  status: FinalizeStatus,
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

/**
 * The newest Office email correction for this claimed candidate, or null
 * when there is none. "claim_lost" when the fencing check fails. Any
 * other RPC error is logged (code only, never the email) and treated as
 * "no correction" — the candidate then stays email_missing, exactly as
 * before this lookup existed.
 */
async function lookupEmailCorrection(
  supabase: ReturnType<typeof createAdminClient>,
  id: string,
  claimToken: string,
): Promise<string | null | "claim_lost"> {
  const { data, error } = await supabase.rpc("zvoove_inbound_claimed_email_correction", {
    p_id: id,
    p_claim_token: claimToken,
  });

  if (error) {
    if (error.code === "P0002") {
      return "claim_lost";
    }
    console.error("zvoove_inbound_claimed_email_correction_failed", { code: error.code ?? "UNKNOWN" });
    return null;
  }

  const row = (data as { email: string }[] | null)?.[0];
  return row?.email ?? null;
}

/**
 * The sole path for a candidate-detail 404. Delegates the entire
 * streak-increment/threshold decision to the dedicated, atomically-
 * fenced RPC (see the migration's own header comment for why this is
 * not a parameter on the generic finalize() above) and maps its result
 * to the corresponding outcome — `processing_failed` (still under
 * threshold, retryable next pass) or the new `candidate_not_found`
 * (threshold reached, blocked until an explicit requeue).
 */
async function finalizeNotFound(
  supabase: ReturnType<typeof createAdminClient>,
  id: string,
  claimToken: string,
): Promise<ProcessCandidateOutcome> {
  const { data, error } = await supabase.rpc("zvoove_inbound_finalize_candidate_not_found", {
    p_id: id,
    p_claim_token: claimToken,
  });

  if (error) {
    if (error.code !== "P0002") {
      console.error("zvoove_inbound_finalize_candidate_not_found_failed", { code: error.code ?? "UNKNOWN" });
    }
    return { outcome: "claim_lost" };
  }

  const row = (data as { id: string; status: string }[] | null)?.[0];
  if (!row) {
    console.error("zvoove_inbound_finalize_candidate_not_found_empty_result", {});
    return { outcome: "claim_lost" };
  }

  return row.status === "candidate_not_found"
    ? { outcome: "candidate_not_found" }
    : { outcome: "processing_failed", errorCode: "not_found" };
}

/**
 * Resets the not-found streak after a successful candidate-detail GET —
 * proof the resource currently exists, independent of what any
 * downstream branch decides. Called exactly once, before any of those
 * branches run. Returns "claim_lost" (never throws) on a fencing
 * failure, so the caller can abandon this attempt the same way every
 * other lost-claim path in this file already does, rather than
 * proceeding with a claim_token that is no longer valid.
 */
async function resetNotFoundStreak(
  supabase: ReturnType<typeof createAdminClient>,
  id: string,
  claimToken: string,
): Promise<"reset" | "claim_lost"> {
  const { error } = await supabase.rpc("zvoove_inbound_reset_candidate_not_found_streak", {
    p_id: id,
    p_claim_token: claimToken,
  });

  if (error) {
    if (error.code !== "P0002") {
      console.error("zvoove_inbound_reset_candidate_not_found_streak_failed", { code: error.code ?? "UNKNOWN" });
    }
    return "claim_lost";
  }
  return "reset";
}

export type ProcessingPassSummary = {
  attempted: number;
  outcomes: Record<string, number>;
};

const DEFAULT_BATCH_LIMIT = 20;

/**
 * Processes up to `limit` pending (discovered/processing_failed/
 * import_failed) inbound work items, one at a time. One candidate's
 * failure — even an unexpected exception — never stops the batch;
 * every outcome (including an unexpected error) is tallied and the
 * pass continues.
 */
export async function runZvooveInboundProcessingPass(limit = DEFAULT_BATCH_LIMIT): Promise<ProcessingPassSummary> {
  const supabase = createAdminClient();

  const { data: rows, error } = await supabase
    .from("zvoove_inbound_candidates")
    .select("id")
    .in("status", ["discovered", "processing_failed", "import_failed"])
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
