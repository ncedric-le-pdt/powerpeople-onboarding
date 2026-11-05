import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { hashResumeToken } from "@/lib/applicants/tokens";
import {
  INFORMATION_REQUEST_ANSWER_MAX_LENGTH,
  isWellFormedInformationRequestToken,
} from "@/lib/information-requests/config";

/** What the applicant is allowed to learn about a link: nothing but its state and the Office message. */
export type InformationRequestLookup =
  | { outcome: "ok"; message: string }
  | { outcome: "answered"; answeredAt: string }
  | { outcome: "expired" }
  | { outcome: "invalid" }
  | { outcome: "error" };

type LookupRow = { outcome: string; message: string | null; answered_at: string | null };
type SubmitRow = { outcome: string; answered_at: string | null };

function logFailure(operation: string, code: string | undefined | null) {
  console.error(operation, { code: code ?? "UNKNOWN" });
}

/**
 * Read-only: opening the link never changes state, so a mail scanner or
 * link preview that fetches it has no effect. A malformed token is rejected
 * before it reaches the database.
 */
export async function lookupInformationRequest(token: string): Promise<InformationRequestLookup> {
  if (!isWellFormedInformationRequestToken(token)) return { outcome: "invalid" };

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("information_request_lookup", {
    p_token_hash: hashResumeToken(token),
  });
  if (error) {
    logFailure("Failed to look up information request", error.code);
    return { outcome: "error" };
  }

  const row = (data as LookupRow[] | null)?.[0];
  if (!row) {
    logFailure("Failed to look up information request", "UNEXPECTED_RESPONSE_SHAPE");
    return { outcome: "error" };
  }
  if (row.outcome === "ok" && row.message) return { outcome: "ok", message: row.message };
  if (row.outcome === "answered" && row.answered_at) return { outcome: "answered", answeredAt: row.answered_at };
  if (row.outcome === "expired") return { outcome: "expired" };
  return { outcome: "invalid" };
}

export type InformationRequestSubmitResult =
  | { outcome: "submitted"; answeredAt: string }
  | { outcome: "already_answered"; answeredAt: string }
  | { outcome: "expired" }
  | { outcome: "invalid" }
  | { outcome: "empty" }
  | { outcome: "too_long" }
  | { outcome: "error" };

/**
 * Stores the answer, once. The database locks the request row, so a double
 * click, a retry or a second tab can never overwrite or duplicate an answer:
 * the later call reports 'already_answered'. Length is checked here as well
 * as by the database.
 */
export async function submitInformationRequestAnswer(
  token: string,
  answer: unknown,
): Promise<InformationRequestSubmitResult> {
  if (!isWellFormedInformationRequestToken(token)) return { outcome: "invalid" };
  if (typeof answer !== "string") return { outcome: "empty" };
  const trimmed = answer.trim();
  if (trimmed === "") return { outcome: "empty" };
  if (trimmed.length > INFORMATION_REQUEST_ANSWER_MAX_LENGTH) return { outcome: "too_long" };

  const supabase = createAdminClient();
  const { data, error } = await supabase.rpc("information_request_submit_answer", {
    p_token_hash: hashResumeToken(token),
    p_answer: trimmed,
  });
  if (error) {
    logFailure("Failed to submit information request answer", error.code);
    return { outcome: "error" };
  }

  const row = (data as SubmitRow[] | null)?.[0];
  if (!row) {
    logFailure("Failed to submit information request answer", "UNEXPECTED_RESPONSE_SHAPE");
    return { outcome: "error" };
  }
  if ((row.outcome === "submitted" || row.outcome === "already_answered") && row.answered_at) {
    return { outcome: row.outcome, answeredAt: row.answered_at };
  }
  if (row.outcome === "expired") return { outcome: "expired" };
  if (row.outcome === "invalid_answer") return { outcome: "empty" };
  return { outcome: "invalid" };
}
