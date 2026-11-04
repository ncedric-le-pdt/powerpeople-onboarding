import "server-only";
import { combinedEvidenceChecksum, combinePermitFilesToPdf, CombinedPdfError } from "./combined-permit-pdf";
import { downloadDocumentBytes, loadStoredDocument, sha256Hex } from "./document-bytes";
import type { DocumentSide } from "@/lib/onboarding/document-sides";

// Reading the stored originals for an export. Server-side only, through the
// admin client behind document-bytes; nothing here logs file content, names
// or checksums.

export type LoadedSource = {
  documentId: string;
  bytes: Buffer;
  sha256: string;
  mimeType: string;
  originalFilename: string;
  side: DocumentSide | null;
};

/**
 * Reads one document's bytes from Storage and applies the integrity check
 * that precedes everything that leaves for Zvoove: an empty or
 * size-mismatching read (truncated download, wrong object) must never be
 * sent, and its checksum must never become export evidence. Returns null
 * on any failure (nothing is uploaded; the row stays retryable).
 */
export async function loadSource(applicantId: string, documentType: string, documentId: string): Promise<LoadedSource | null> {
  const stored = await loadStoredDocument(applicantId, documentId);
  if (!stored) {
    return null;
  }

  const bytes = await downloadDocumentBytes(stored.storagePath);
  if (!bytes) {
    return null;
  }

  if (bytes.length === 0 || (typeof stored.fileSize === "number" && bytes.length !== stored.fileSize)) {
    console.error("zvoove_document_export_precheck_failed", { documentType, reason: "size_mismatch" });
    return null;
  }

  return {
    documentId,
    bytes,
    sha256: sha256Hex(bytes),
    mimeType: stored.mimeType,
    originalFilename: stored.originalFilename,
    side: stored.side ?? null,
  };
}

export type CombinedPermit = {
  /** The combined PDF, first file first. */
  bytes: Buffer;
  /** SHA-256 of `bytes`. */
  contentSha256: string;
  /** Idempotency key derived from both source hashes. */
  evidenceChecksum: string;
  sources: { documentId: string; side: DocumentSide; sha256: string }[];
};

/**
 * Reads both files and merges them into one PDF, in the order given. Null
 * when a file cannot be read or merged (unsupported, encrypted or damaged
 * file) — the caller uploads and records nothing.
 */
export async function buildCombinedPermit(
  applicantId: string,
  documentType: string,
  firstDocumentId: string,
  secondDocumentId: string,
): Promise<CombinedPermit | null> {
  const front = await loadSource(applicantId, documentType, firstDocumentId);
  const back = front ? await loadSource(applicantId, documentType, secondDocumentId) : null;
  if (!front || !back) {
    return null;
  }

  let combined: Buffer;
  try {
    combined = await combinePermitFilesToPdf([
      { bytes: front.bytes, mimeType: front.mimeType },
      { bytes: back.bytes, mimeType: back.mimeType },
    ]);
  } catch (err) {
    console.error("zvoove_document_export_precheck_failed", {
      documentType,
      reason: err instanceof CombinedPdfError ? err.reason : "combine_failed",
    });
    return null;
  }

  return {
    bytes: combined,
    contentSha256: sha256Hex(combined),
    evidenceChecksum: combinedEvidenceChecksum(front.sha256, back.sha256),
    sources: [
      { documentId: firstDocumentId, side: "front", sha256: front.sha256 },
      { documentId: secondDocumentId, side: "back", sha256: back.sha256 },
    ],
  };
}
