import "server-only";
import { zvooveGetBinary } from "../http-client";
import { transferTimeoutMs } from "../transfer-timeout";
import { sha256Hex } from "./document-bytes";

// Read-only check: is this exact document (by SHA-256) already stored in
// Zvoove for the target? It performs GET requests only — it never uploads,
// deletes or modifies anything in Zvoove.
//
// What it can and cannot establish:
//
//   found     A byte-identical copy was read from Zvoove. Positive
//             evidence; safe to act on.
//   no_match  Every file the list returned was read and none matched.
//             This is ADVISORY ONLY and is never proof of absence: the
//             Zvoove file list is not proven to be complete (its paging
//             behaviour is undocumented in this codebase), and Zvoove may
//             store a file with different bytes than were sent. Callers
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
  | { outcome: "unknown"; reason: PresenceUnknownReason };

const MAX_FILES_TO_COMPARE = 25;

/** Total time one presence check may spend reading file contents. */
export const RECOVERY_TIME_BUDGET_MS = 120_000;

async function contentMatches(
  file: RemoteFileIdentity,
  expectedSha256: string,
  expectedBytes: number,
  timeoutMs: number,
): Promise<boolean | null> {
  const result = await zvooveGetBinary(`/temp-staffing-de/v1/documents/${file.contactId}/${file.contactDbId}/content`, {
    timeoutMs: Math.max(1_000, Math.min(transferTimeoutMs(expectedBytes), timeoutMs)),
  });
  if (!result.success) {
    return null;
  }
  return sha256Hex(result.data) === expectedSha256;
}

export async function verifyRemoteDocumentPresence(input: {
  listFiles: () => Promise<RemoteFileIdentity[] | null>;
  expectedSha256: string;
  expectedBytes: number;
  /** A file identity an earlier attempt already recorded for this document, if any. */
  knownFile?: RemoteFileIdentity | null;
  timeBudgetMs?: number;
}): Promise<PresenceResult> {
  const deadline = Date.now() + (input.timeBudgetMs ?? RECOVERY_TIME_BUDGET_MS);
  const remaining = () => deadline - Date.now();

  if (input.knownFile) {
    const matches = await contentMatches(input.knownFile, input.expectedSha256, input.expectedBytes, remaining());
    if (matches === true) {
      return { outcome: "found", file: input.knownFile, matchingFiles: 1 };
    }
    return { outcome: "unknown", reason: matches === null ? "content_unreadable" : "known_file_mismatch" };
  }

  const files = await input.listFiles();
  if (files === null) {
    return { outcome: "unknown", reason: "listing_failed" };
  }
  if (files.length > MAX_FILES_TO_COMPARE) {
    return { outcome: "unknown", reason: "too_many_files" };
  }

  const matching: RemoteFileIdentity[] = [];
  let unreadable = false;
  let outOfTime = false;
  for (const file of files) {
    if (remaining() <= 1_000) {
      outOfTime = true;
      break;
    }
    const matches = await contentMatches(file, input.expectedSha256, input.expectedBytes, remaining());
    if (matches === true) {
      matching.push(file);
    } else if (matches === null) {
      unreadable = true;
    }
  }

  if (matching.length > 0) {
    return { outcome: "found", file: matching[0], matchingFiles: matching.length };
  }
  if (outOfTime) {
    return { outcome: "unknown", reason: "time_budget_exceeded" };
  }
  if (unreadable) {
    return { outcome: "unknown", reason: "content_unreadable" };
  }
  return { outcome: "no_match", filesChecked: files.length };
}
