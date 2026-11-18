import "server-only";
import type { ZvooveFailureFields } from "../failure-fields";
import { transferTimeoutMs } from "../transfer-timeout";
import { readbackMatches } from "./document-readback";

// Read-only check: is this exact document (by SHA-256) already stored in
// Zvoove for the target? It performs GET requests only — it never uploads,
// deletes or modifies anything in Zvoove.
//
// What it can and cannot establish:
//
//   found     A byte-identical copy was read from Zvoove. Positive
//             evidence; safe to act on.
//   no_match  Every file the list returned was read and none matched.
//             This is ADVISORY ONLY and is never proof of absence: Zvoove
//             may store a file with different bytes than were sent, and the
//             candidate-side file list has no documented paging contract.
//             (The employee document list IS paged, zero-based, and is read
//             completely or not at all: employee-document-list.ts.) Callers
//             must never release a document for re-sending on this alone.
//   unknown   The list or a file could not be read, the list was too
//             large, or the time budget ran out.
//
// The whole check stays inside a fixed time budget (see
// RECOVERY_TIME_BUDGET_MS) so it finishes well within the export claim's
// lifetime (5 minutes).

export type RemoteFileIdentity = { contactId: number; contactDbId: number };

export type PresenceUnknownReason =
  | "listing_failed"
  | "content_unreadable"
  | "too_many_files"
  | "known_file_mismatch"
  | "time_budget_exceeded";

export type PresenceResult =
  | { outcome: "found"; file: RemoteFileIdentity; matchingFiles: number }
  | { outcome: "no_match"; filesChecked: number }
  // `failure` (diagnostic only) is the underlying category of the Zvoove call
  // that could not be completed — rate_limited, timeout, server_error, ... —
  // when there was one. It never changes `reason`.
  | { outcome: "unknown"; reason: PresenceUnknownReason; failure?: ZvooveFailureFields };

/** Receives the failure of a listing call that returned null (diagnostics only). */
export type ListFailureSink = (failure: ZvooveFailureFields) => void;

/**
 * The most files whose CONTENT this check will download and hash. A longer list answers "unknown / too_many_files",
 * which every caller treats as "do not upload": it fails closed, but it also means that for an employee with more
 * than 25 documents (payslips alone are monthly) a document with an uncertain earlier attempt can be neither found
 * nor released by this check. Pre-existing; tracked as a separate issue (narrow the comparison set, e.g. by the
 * documented CreatedFrom filter, instead of hashing the whole list).
 *
 * Only records WITH a contact identity are compared: a record without contactId/contactDbId cannot be downloaded,
 * so it can never produce a match (no false positive), but it is also invisible here.
 */
const MAX_FILES_TO_COMPARE = 25;

/** Total time one presence check may spend reading file contents. */
export const RECOVERY_TIME_BUDGET_MS = 120_000;

type ContentCheck = { matches: boolean | null; failure?: ZvooveFailureFields };

async function contentMatches(
  file: RemoteFileIdentity,
  expectedSha256: string,
  expectedBytes: number,
  timeoutMs: number,
): Promise<ContentCheck> {
  const result = await readbackMatches(
    file.contactId,
    file.contactDbId,
    expectedSha256,
    Math.max(1_000, Math.min(transferTimeoutMs(expectedBytes), timeoutMs)),
  );
  return result.match === null ? { matches: null, failure: result.failure } : { matches: result.match };
}

export async function verifyRemoteDocumentPresence(input: {
  listFiles: (onFailure: ListFailureSink) => Promise<RemoteFileIdentity[] | null>;
  expectedSha256: string;
  expectedBytes: number;
  /** A file identity an earlier attempt already recorded for this document, if any. */
  knownFile?: RemoteFileIdentity | null;
  timeBudgetMs?: number;
}): Promise<PresenceResult> {
  const deadline = Date.now() + (input.timeBudgetMs ?? RECOVERY_TIME_BUDGET_MS);
  const remaining = () => deadline - Date.now();

  if (input.knownFile) {
    const check = await contentMatches(input.knownFile, input.expectedSha256, input.expectedBytes, remaining());
    if (check.matches === true) {
      return { outcome: "found", file: input.knownFile, matchingFiles: 1 };
    }
    return {
      outcome: "unknown",
      reason: check.matches === null ? "content_unreadable" : "known_file_mismatch",
      ...(check.failure ? { failure: check.failure } : {}),
    };
  }

  let listFailure: ZvooveFailureFields | undefined;
  const files = await input.listFiles((failure) => {
    listFailure = failure;
  });
  if (files === null) {
    return { outcome: "unknown", reason: "listing_failed", ...(listFailure ? { failure: listFailure } : {}) };
  }
  if (files.length > MAX_FILES_TO_COMPARE) {
    return { outcome: "unknown", reason: "too_many_files" };
  }

  const matching: RemoteFileIdentity[] = [];
  let unreadable = false;
  let readFailure: ZvooveFailureFields | undefined;
  let outOfTime = false;
  for (const file of files) {
    if (remaining() <= 1_000) {
      outOfTime = true;
      break;
    }
    const check = await contentMatches(file, input.expectedSha256, input.expectedBytes, remaining());
    if (check.matches === true) {
      matching.push(file);
    } else if (check.matches === null) {
      unreadable = true;
      readFailure ??= check.failure;
    }
  }

  if (matching.length > 0) {
    return { outcome: "found", file: matching[0], matchingFiles: matching.length };
  }
  if (outOfTime) {
    return { outcome: "unknown", reason: "time_budget_exceeded" };
  }
  if (unreadable) {
    return { outcome: "unknown", reason: "content_unreadable", ...(readFailure ? { failure: readFailure } : {}) };
  }
  return { outcome: "no_match", filesChecked: files.length };
}
