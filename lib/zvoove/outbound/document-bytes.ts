import "server-only";
import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { toDocumentSide, type DocumentSide } from "@/lib/onboarding/document-sides";

// Same bucket name as lib/applicants/document-service.ts /
// lib/office/applicant-export-service.ts — not re-exported from either
// (both are applicant/office-facing modules this outbound-Zvoove layer
// must not depend on) since it is a fixed, stable constant, not a value
// worth threading through a shared import.
const DOCUMENT_BUCKET = "applicant-documents";

export type StoredDocument = {
  storagePath: string;
  mimeType: string;
  originalFilename: string;
  fileSize: number | null;
  documentType?: string | null;
  side?: DocumentSide | null;
};

/**
 * Loads exactly the Storage-relevant metadata for one applicant-owned
 * document, filtered by both id and applicant_id — same ownership-oracle
 * avoidance as every other document read in this project.
 */
export async function loadStoredDocument(applicantId: string, documentId: string): Promise<StoredDocument | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_documents")
    .select("storage_path, mime_type, original_filename, file_size, document_type, side")
    .eq("id", documentId)
    .eq("applicant_id", applicantId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  return {
    storagePath: data.storage_path,
    mimeType: data.mime_type,
    originalFilename: data.original_filename,
    fileSize: typeof data.file_size === "number" ? data.file_size : null,
    documentType: typeof data.document_type === "string" ? data.document_type : null,
    side: toDocumentSide(data.side),
  };
}

/**
 * Downloads one document's raw bytes from Storage — same
 * `.storage.from(BUCKET).download(path)` call as
 * lib/office/applicant-export-service.ts's own collectApplicantDocuments,
 * extracted here as its own small function since T11's adapters need the
 * bytes without the ZIP-assembly logic that surrounds it there.
 */
export async function downloadDocumentBytes(storagePath: string): Promise<Buffer | null> {
  const supabase = createAdminClient();
  const { data, error } = await supabase.storage.from(DOCUMENT_BUCKET).download(storagePath);

  if (error || !data) {
    return null;
  }

  return Buffer.from(await data.arrayBuffer());
}

/** Lowercase hex SHA-256 — matches applicant_zvoove_document_exports.sha256_checksum's own format check. */
export function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}
