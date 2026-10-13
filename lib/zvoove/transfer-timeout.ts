// Request timeout for a Zvoove call that moves a whole document (multipart
// upload, content read-back). Pure — no I/O, safe to import anywhere.
//
// Zvoove list/lookup calls keep the fixed 10 s timeout: they carry no
// payload. A document transfer's duration grows with the file, and a fixed
// 10 s is marginal for a document close to the 10 MiB upload ceiling on an
// ordinary uplink. A longer timeout never changes what is sent; it only
// turns an unnecessary "outcome unknown" (timeout) into a known outcome.
// Files up to 1 MiB keep exactly the previous 10 s.
const BASE_TIMEOUT_MS = 10_000;
const PER_MIB_MS = 5_000;
const MAX_TIMEOUT_MS = 90_000;
const MIB = 1_048_576;

export function transferTimeoutMs(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= MIB) {
    return BASE_TIMEOUT_MS;
  }
  return Math.min(MAX_TIMEOUT_MS, BASE_TIMEOUT_MS + Math.ceil(bytes / MIB) * PER_MIB_MS);
}
