import "server-only";
import JSZip from "jszip";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOfficeApplicantDetail, type OfficeApplicantDocumentItem } from "@/lib/office/applicant-detail-service";
import { getOfficeApplicantWorkflow } from "@/lib/office/applicant-workflow-service";
import { buildExportZipFilename } from "@/lib/office/export-filename";
import { isActiveDocumentType } from "@/lib/onboarding/document-requirements";
import { controlledExportFilename, toDocumentSide } from "@/lib/onboarding/document-sides";
import type { Branch } from "@/lib/data/branches";
import { safeDocumentFilename } from "@/lib/uploads/safe-filename";

const GENERIC_ERROR_MESSAGE = "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.";
const NOT_EXPORT_READY_ERROR_MESSAGE =
  "Dieser Bewerber ist nicht mehr exportbereit. Bitte laden Sie die Seite neu.";

export const DOCUMENT_BUCKET = "applicant-documents";
export const DOCUMENTS_FOLDER_NAME = "Dokumente";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export type GenerateApplicantExportResult =
  | { success: true; filename: string; zipBuffer: Buffer }
  | { success: false; error: string };

type OwnedDocumentStorageRow = {
  id: string;
  storage_path: string;
  original_filename: string;
  side?: string | null;
  document_type?: string | null;
  mime_type?: string | null;
};

/**
 * Loads storage_path/original_filename for exactly the documents this
 * applicant owns, scoped by both applicant_id and id in one query — same
 * ownership-oracle avoidance as document-review-service.ts's own
 * loadOwnedOfficeDocumentRow. storage_path never leaves this function;
 * it's used immediately below to read the file server-side and then
 * discarded.
 */
export async function loadOwnedDocumentStorageRows(
  applicantId: string,
  documentIds: string[],
): Promise<OwnedDocumentStorageRow[]> {
  if (documentIds.length === 0) {
    return [];
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_documents")
    .select("id, storage_path, original_filename, side, document_type, mime_type")
    .eq("applicant_id", applicantId)
    .in("id", documentIds);

  if (error) {
    console.error("Failed to load owned document storage rows for export", {
      code: error.code ?? "UNKNOWN",
    });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  return data ?? [];
}

/**
 * Avoids two documents silently colliding inside the ZIP's Dokumente/
 * folder (e.g. two files both named "Foto.jpg") — JSZip would otherwise
 * create two same-named entries and most archive tools only ever surface
 * one on extraction. Appends " (2)", " (3)", ... before the extension on
 * any repeat; the first occurrence of a name is never renamed.
 *
 * Names that differ only in case or Unicode form collide too: Windows and
 * macOS would extract "Foto.jpg" and "foto.jpg" onto the same file. So
 * `usedNames` holds comparison keys, not the names themselves.
 */
export function dedupeFilename(filename: string, usedNames: Set<string>): string {
  const key = (name: string) => name.normalize("NFC").toLowerCase();
  if (!usedNames.has(key(filename))) {
    usedNames.add(key(filename));
    return filename;
  }

  const lastDot = filename.lastIndexOf(".");
  const base = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  const extension = lastDot > 0 ? filename.slice(lastDot) : "";

  let counter = 2;
  let candidate = `${base} (${counter})${extension}`;
  while (usedNames.has(key(candidate))) {
    counter += 1;
    candidate = `${base} (${counter})${extension}`;
  }
  usedNames.add(key(candidate));
  return candidate;
}

export type CollectedApplicantDocument = { filename: string; buffer: Buffer };

/**
 * Downloads every includable document for one applicant from Storage,
 * deduped against collisions within that applicant's own document set —
 * the shared per-applicant step behind both the single-export
 * Dokumente/ folder (generateApplicantExport, below) and each
 * applicant's Dokumente/ subfolder inside a batch export
 * (lib/office/batch-export-service.ts), so neither path re-implements
 * this filtering/download/dedupe logic independently.
 *
 * Trusted not to touch JSZip at all — callers decide where the
 * resulting files are mounted in whichever archive they're building.
 * Not wrapped in its own try/catch: an unexpected throw (Storage
 * .download() rejecting outright, as opposed to resolving with an
 * {error} field) is intentionally left for the caller's own assembly
 * try/catch to convert into a safe generic result, exactly like before
 * this was extracted.
 */
export async function collectApplicantDocuments(
  applicantId: string,
  documents: OfficeApplicantDocumentItem[],
): Promise<CollectedApplicantDocument[]> {
  // Skip missing documents (documentId null — never uploaded) and any
  // not-yet-confirmed upload (pending_upload — its Storage object isn't
  // guaranteed to exist/match, same DOWNLOADABLE_STATUSES boundary as
  // document-review-service.ts). Every other active status (uploaded,
  // verified, rejected) is included — office_get_applicant_documents
  // never returns a superseded document in the first place. Retired
  // document types (Ticket P1: identity_document) are never packaged
  // again; their stored files are left in place, only excluded here.
  const includedDocuments = documents.filter(
    (item): item is typeof item & { documentId: string } =>
      item.documentId !== null &&
      item.status !== null &&
      item.status !== "pending_upload" &&
      isActiveDocumentType(item.documentType),
  );

  const storageRows = await loadOwnedDocumentStorageRows(
    applicantId,
    includedDocuments.map((item) => item.documentId),
  );
  const storageRowById = new Map(storageRows.map((row) => [row.id, row]));

  const supabase = createAdminClient();
  const usedDocumentNames = new Set<string>();
  const collected: CollectedApplicantDocument[] = [];

  for (const item of includedDocuments) {
    const row = storageRowById.get(item.documentId);
    if (!row) {
      // Vanished between the detail load and this query — extremely
      // unlikely (documents are never deleted) and handled the same as
      // any other missing document: skipped, per the ticket's own
      // "skip missing documents" rule, not a hard failure.
      continue;
    }

    const { data: fileBlob, error: downloadError } = await supabase.storage
      .from(DOCUMENT_BUCKET)
      .download(row.storage_path);

    if (downloadError || !fileBlob) {
      console.error("Failed to download document for export, skipping", {
        applicantId,
        documentId: item.documentId,
        code: downloadError?.name ?? "UNKNOWN",
      });
      continue;
    }

    const fileBuffer = Buffer.from(await fileBlob.arrayBuffer());
    // A Vorseite/Rückseite is named for what it is ("Aufenthaltstitel-
    // Vorseite.jpg"), not after the applicant's scanner; every other
    // document keeps its original name, made safe as a ZIP entry — rows
    // stored before upload-time sanitising may hold any string.
    const side = toDocumentSide(row.side);
    const sidedName = side
      ? controlledExportFilename({ documentType: row.document_type ?? "", side, mimeType: row.mime_type ?? "", documentId: row.id })
      : null;
    const filename = dedupeFilename(
      sidedName ?? safeDocumentFilename(row.original_filename, row.mime_type ?? ""),
      usedDocumentNames,
    );
    collected.push({ filename, buffer: fileBuffer });
  }

  return collected;
}

/**
 * Generates the complete Office export package for one applicant: a ZIP
 * containing only a Dokumente/ folder with every one of the applicant's
 * active documents (UX refinement ticket, Change 8 — the previous
 * Personalfragebogen.pdf at the ZIP root is gone; nothing in this
 * codebase generates that PDF any more) — then records the export in
 * applicant_export_history via office_record_applicant_export.
 *
 * Ordering matters: the RPC (which validates export_ready and assigns
 * the version number) is called only *after* the ZIP is fully built in
 * memory. A failure anywhere during document assembly therefore never
 * creates a history row for a package that doesn't actually exist —
 * see the migration's own header comment for the same point from the
 * database side.
 *
 * Nothing here writes to disk: the ZIP lives only as an in-memory
 * Buffer for the lifetime of this call, satisfying the ticket's
 * "temporary files only, never permanently store" rule trivially
 * (there is no temp file to clean up).
 */
export async function generateApplicantExport(
  applicantId: string,
  officeUserId: string,
  officeBranch: Branch,
): Promise<GenerateApplicantExportResult> {
  if (!isValidUuid(applicantId) || !isValidUuid(officeUserId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // A fast-fail check before spending any effort loading the full detail
  // or building the PDF/ZIP — not a replacement for
  // office_record_applicant_export's own authoritative, row-locked check
  // at the very end (see this function's own closing comment), just an
  // optimization for the common case (workflow state changed since the
  // page loaded) so that case doesn't pay for a full detail load and
  // PDF/ZIP build it's only going to throw away. Also the first branch
  // check on this path: getOfficeApplicantWorkflow now raises/treats a
  // wrong-branch applicantId identically to a nonexistent one, so a
  // cross-branch export request is rejected here, before any Storage
  // read or ZIP assembly ever happens.
  //
  // Ticket T9.4: 'exported' is accepted here too, matching the RPC's own
  // (unchanged) eligibility check — the ZIP/document bundle is a
  // workflow-neutral download available for both export_ready and
  // exported applicants; only a confirmed structured Zvoove export may
  // ever move an applicant between those two states now.
  const workflow = await getOfficeApplicantWorkflow(applicantId, officeBranch);
  if (workflow === null || (workflow.status !== "export_ready" && workflow.status !== "exported")) {
    return { success: false, error: NOT_EXPORT_READY_ERROR_MESSAGE };
  }

  const detailResult = await getOfficeApplicantDetail(applicantId, officeBranch);
  if (detailResult.status === "not_found") {
    // A browser-supplied applicantId should never legitimately reach
    // this state (the page itself already 404s first) — collapsed to
    // the same generic message as every other unexpected-state case,
    // matching document-review-service.ts's mapMutationError posture.
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  const { detail } = detailResult;

  // Document fetch + ZIP assembly is wrapped in one try/catch — neither
  // jszip nor the Storage .download() call are trusted not to throw (as
  // opposed to resolving with an { error } field), and an uncaught
  // exception here would otherwise fall through to Next.js's own
  // default 500 response, which is not on this project's German/generic-
  // message convention. Deliberately narrow: it wraps only package
  // assembly, not the RPC call below, which already has its own
  // structured P0002/P0003 error mapping and must keep working exactly
  // as before. A throw anywhere in this block means the ZIP was never
  // finished, so office_record_applicant_export (below) is never
  // reached and no history row is ever created — same "no orphan row"
  // guarantee as every other failure path in this function, just
  // covering the unexpected/programming-error case too, not only the
  // anticipated ones already handled inline (zip.folder() returning
  // null, a Storage-reported download error).
  let zipFilename: string;
  let zipBuffer: Buffer;

  try {
    const collected = await collectApplicantDocuments(applicantId, detail.documents);

    const zip = new JSZip();
    const documentsFolder = zip.folder(DOCUMENTS_FOLDER_NAME);
    if (!documentsFolder) {
      throw new Error("Failed to create Dokumente folder in export ZIP");
    }

    for (const document of collected) {
      documentsFolder.file(document.filename, document.buffer);
    }

    zipFilename = buildExportZipFilename(detail.firstName, detail.lastName, new Date());
    zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
  } catch (error) {
    // Technical detail (message/name only, never a raw stack dump into
    // structured logs some downstream tool might forward elsewhere)
    // stays server-side. The browser-facing result is always the same
    // fixed, generic German message regardless of which step failed or
    // what the underlying library said — never error.message,
    // never a filesystem/Storage path, never an id/token, never a
    // stack trace.
    console.error("Failed to build export package (ZIP/document assembly)", {
      applicantId,
      name: error instanceof Error ? error.name : "UNKNOWN",
      message: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const supabaseAdmin = createAdminClient();
  const { error: rpcError } = await supabaseAdmin.rpc("office_record_applicant_export", {
    p_applicant_id: applicantId,
    p_office_user_id: officeUserId,
    p_generated_filename: zipFilename,
    p_office_branch: officeBranch,
  });

  if (rpcError) {
    console.error("Failed to record applicant export", { code: rpcError.code ?? "UNKNOWN" });
    if (rpcError.code === "P0003") {
      return { success: false, error: NOT_EXPORT_READY_ERROR_MESSAGE };
    }
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, filename: zipFilename, zipBuffer };
}
