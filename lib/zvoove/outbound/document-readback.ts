import "server-only";
import { zvooveGetBinary } from "../http-client";
import { failureFields, type ZvooveFailureFields } from "../failure-fields";
import { sha256Hex } from "./document-bytes";

// Read-only comparison of one file stored in Zvoove with the bytes we sent.
// `match` is null only when the content could not be read, and then says why
// (code, status, timing) — the boolean|null contract every caller already had
// is unchanged; the failure travels alongside purely for diagnosis.
export type ReadbackResult = { match: boolean; failure?: undefined } | { match: null; failure: ZvooveFailureFields };

export async function readbackMatches(
  contactId: number,
  contactDbId: number,
  expectedSha256: string,
  timeoutMs: number,
): Promise<ReadbackResult> {
  const result = await zvooveGetBinary(`/temp-staffing-de/v1/documents/${contactId}/${contactDbId}/content`, { timeoutMs });
  if (!result.success) {
    return { match: null, failure: failureFields(result.error) };
  }
  return { match: sha256Hex(result.data) === expectedSha256 };
}
