import "server-only";
import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { COMPLETION_BUCKET } from "./service";
import { completionExportFilename, PERSONALNUMMER_SOURCES, type PersonalnummerSource } from "./render";

// Least-privilege read interface for whatever later attaches a stored completion PDF to another system.
// It is deliberately NOT an exporter: it sends nothing anywhere.
//
//   * getCompletionExportRef      what the document is (identity of the evidence), with no personal data:
//                                 no name, no Personalnummer value, no storage path.
//   * checkCompletionIdentity     the authoritative gate immediately before a send. The caller passes the
//                                 identity ITS resolver verified; the answer is a closed word and never the
//                                 recorded value.
//   * loadVerifiedCompletionBytes the bytes, only after size and SHA-256 equal what was recorded.
//
// All three are service_role-only database functions; a caller outside the server cannot reach them.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CompletionIdentityState =
  | "not_finalized"
  | "not_recorded"
  | "no_link"
  | "match"
  | "transition_evidence_required"
  | "mismatch";

export type CompletionIdentityCheck = CompletionIdentityState | "not_found";

export type CompletionExportRef = {
  documentId: string;
  submissionId: string;
  applicantId: string;
  status: "pending" | "generating" | "finalized" | "failed";
  submittedAt: string;
  generatedAt: string | null;
  pdfSha256: string | null;
  byteSize: number | null;
  generatorVersion: string | null;
  identityBasis: "open" | "recorded" | "legacy_unrecorded";
  personalnummerSource: PersonalnummerSource | null;
  /** Advisory comparison of the recorded identity with the applicant's current link. Never permission by itself. */
  identityState: CompletionIdentityState;
  /** Deterministic name for the export; null until the document is finalized. */
  exportFilename: string | null;
};

type RefRow = {
  document_id: string;
  submission_id: string;
  applicant_id: string;
  status: CompletionExportRef["status"];
  submitted_at: string;
  generated_at: string | null;
  pdf_sha256: string | null;
  byte_size: number | null;
  generator_version: string | null;
  identity_basis: CompletionExportRef["identityBasis"];
  rendered_personalnummer_source: string | null;
  identity_state: CompletionIdentityState;
};

const IDENTITY_STATES = new Set<string>([
  "not_finalized",
  "not_recorded",
  "no_link",
  "match",
  "transition_evidence_required",
  "mismatch",
]);

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** null = no such document; "error" = the read failed (callers treat it as not exportable). */
export async function getCompletionExportRef(documentId: string): Promise<CompletionExportRef | null | "error"> {
  if (!UUID_PATTERN.test(documentId)) return null;
  const { data, error } = await createAdminClient().rpc("get_belehrung_completion_export_ref", { p_document_id: documentId });
  if (error) {
    console.error("belehrung_completion_export_ref_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  const row = ((data ?? []) as RefRow[])[0];
  if (!row) return null;
  if (!IDENTITY_STATES.has(row.identity_state)) return "error";
  return {
    documentId: row.document_id,
    submissionId: row.submission_id,
    applicantId: row.applicant_id,
    status: row.status,
    submittedAt: row.submitted_at,
    generatedAt: row.generated_at,
    pdfSha256: row.pdf_sha256,
    byteSize: row.byte_size,
    generatorVersion: row.generator_version,
    identityBasis: row.identity_basis,
    personalnummerSource: PERSONALNUMMER_SOURCES.includes(row.rendered_personalnummer_source as PersonalnummerSource)
      ? (row.rendered_personalnummer_source as PersonalnummerSource)
      : null,
    identityState: row.identity_state,
    exportFilename: row.status === "finalized" && row.pdf_sha256 ? completionExportFilename(row.submitted_at, row.pdf_sha256) : null,
  };
}

/**
 * Only "match" permits anything. Every other answer, an unreadable database and malformed input included,
 * means: do not send. `verified` is the identity the caller's resolver verified against zvoove.
 */
export async function checkCompletionIdentity(
  documentId: string,
  verified: { personalnummer: string; source: PersonalnummerSource },
): Promise<CompletionIdentityCheck | "error"> {
  if (!UUID_PATTERN.test(documentId)) return "not_found";
  const { data, error } = await createAdminClient().rpc("check_belehrung_completion_identity", {
    p_document_id: documentId,
    p_verified_personalnummer: verified.personalnummer,
    p_verified_source: verified.source,
  });
  if (error) {
    console.error("belehrung_completion_identity_check_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  return typeof data === "string" && (data === "not_found" || IDENTITY_STATES.has(data)) ? (data as CompletionIdentityCheck) : "error";
}

export type VerifiedCompletionBytes =
  | { status: "ok"; bytes: Buffer; sha256: string; byteSize: number }
  | { status: "not_ready" | "unavailable" };

/** The stored PDF, returned only if its size and SHA-256 equal the values recorded when it was finalized. */
export async function loadVerifiedCompletionBytes(documentId: string): Promise<VerifiedCompletionBytes> {
  if (!UUID_PATTERN.test(documentId)) return { status: "not_ready" };
  const admin = createAdminClient();
  const { data: refData, error: refError } = await admin.rpc("get_belehrung_completion_storage_ref", { p_document_id: documentId });
  if (refError) {
    console.error("belehrung_completion_storage_ref_failed", { code: refError.code ?? "UNKNOWN" });
    return { status: "unavailable" };
  }
  const ref = ((refData ?? []) as { storage_path: string | null; pdf_sha256: string | null; byte_size: number | null }[])[0];
  if (!ref || !ref.storage_path || !ref.pdf_sha256 || typeof ref.byte_size !== "number") return { status: "not_ready" };

  const { data, error } = await admin.storage.from(COMPLETION_BUCKET).download(ref.storage_path);
  if (error || !data) {
    console.error("belehrung_completion_download_failed", { code: error?.name ?? "UNKNOWN" });
    return { status: "unavailable" };
  }
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.length !== ref.byte_size || sha256Hex(bytes) !== ref.pdf_sha256) {
    console.error("belehrung_completion_integrity_failed");
    return { status: "unavailable" };
  }
  return { status: "ok", bytes, sha256: ref.pdf_sha256, byteSize: ref.byte_size };
}
