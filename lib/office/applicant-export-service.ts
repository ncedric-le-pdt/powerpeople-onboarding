import "server-only";
import JSZip from "jszip";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { getOfficeApplicantWorkflow } from "@/lib/office/applicant-workflow-service";
import { loadBankDetailsDraft } from "@/lib/applicants/profile-service";
import {
  buildPersonalfragebogenSections,
  generatePersonalfragebogenPdf,
} from "@/lib/office/personalfragebogen-pdf";
import { buildExportZipFilename, buildPersonalfragebogenFilename } from "@/lib/office/export-filename";
import { formatApplicantName } from "@/lib/office/applicant-labels";

const GENERIC_ERROR_MESSAGE = "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.";
const NOT_EXPORT_READY_ERROR_MESSAGE =
  "Dieser Bewerber ist nicht mehr exportbereit. Bitte laden Sie die Seite neu.";

const DOCUMENT_BUCKET = "applicant-documents";
const DOCUMENTS_FOLDER_NAME = "Dokumente";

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
};

/**
 * Loads storage_path/original_filename for exactly the documents this
 * applicant owns, scoped by both applicant_id and id in one query — same
 * ownership-oracle avoidance as document-review-service.ts's own
 * loadOwnedOfficeDocumentRow. storage_path never leaves this function;
 * it's used immediately below to read the file server-side and then
 * discarded.
 */
async function loadOwnedDocumentStorageRows(
  applicantId: string,
  documentIds: string[],
): Promise<OwnedDocumentStorageRow[]> {
  if (documentIds.length === 0) {
    return [];
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("applicant_documents")
    .select("id, storage_path, original_filename")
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
 */
function dedupeFilename(filename: string, usedNames: Set<string>): string {
  if (!usedNames.has(filename)) {
    usedNames.add(filename);
    return filename;
  }

  const lastDot = filename.lastIndexOf(".");
  const base = lastDot > 0 ? filename.slice(0, lastDot) : filename;
  const extension = lastDot > 0 ? filename.slice(lastDot) : "";

  let counter = 2;
  let candidate = `${base} (${counter})${extension}`;
  while (usedNames.has(candidate)) {
    counter += 1;
    candidate = `${base} (${counter})${extension}`;
  }
  usedNames.add(candidate);
  return candidate;
}

/**
 * Generates the complete Office export package for one applicant:
 * Personalfragebogen.pdf (built from live onboarding data, never a
 * screenshot) at the ZIP root, plus every one of the applicant's active
 * documents under Dokumente/ — then records the export in
 * applicant_export_history via office_record_applicant_export.
 *
 * Ordering matters: the RPC (which validates export_ready and assigns
 * the version number) is called only *after* the ZIP is fully built in
 * memory. A failure anywhere during PDF/document assembly therefore
 * never creates a history row for a package that doesn't actually
 * exist — see the migration's own header comment for the same point
 * from the database side.
 *
 * Nothing here writes to disk: the PDF and ZIP both live only as
 * in-memory Buffers for the lifetime of this call, satisfying the
 * ticket's "temporary files only, never permanently store" rule
 * trivially (there is no temp file to clean up).
 */
export async function generateApplicantExport(
  applicantId: string,
  officeUserId: string,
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
  // PDF/ZIP build it's only going to throw away.
  const workflow = await getOfficeApplicantWorkflow(applicantId);
  if (workflow === null || workflow.status !== "export_ready") {
    return { success: false, error: NOT_EXPORT_READY_ERROR_MESSAGE };
  }

  const detailResult = await getOfficeApplicantDetail(applicantId);
  if (detailResult.status === "not_found") {
    // A browser-supplied applicantId should never legitimately reach
    // this state (the page itself already 404s first) — collapsed to
    // the same generic message as every other unexpected-state case,
    // matching document-review-service.ts's mapMutationError posture.
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  const { detail } = detailResult;

  const bankDetails = await loadBankDetailsDraft(applicantId);
  if (!bankDetails) {
    console.error("Failed to load unmasked bank details for export", { applicantId });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // Steps 3-5 (PDF generation, document fetch + ZIP assembly, final ZIP
  // buffer) are wrapped in one try/catch — none of pdfkit, jszip, or the
  // Storage .download() call are trusted not to throw (as opposed to
  // resolving with an { error } field), and an uncaught exception here
  // would otherwise fall through to Next.js's own default 500 response,
  // which is not on this project's German/generic-message convention.
  // Deliberately narrow: it wraps only package assembly, not the
  // RPC call below, which already has its own structured P0002/P0003
  // error mapping and must keep working exactly as before. A throw
  // anywhere in this block means the ZIP was never finished, so
  // office_record_applicant_export (below) is never reached and no
  // history row is ever created — same "no orphan row" guarantee as
  // every other failure path in this function, just covering the
  // unexpected/programming-error case too, not only the anticipated
  // ones already handled inline (zip.folder() returning null, a
  // Storage-reported download error).
  let zipFilename: string;
  let zipBuffer: Buffer;

  try {
    const sections = buildPersonalfragebogenSections(detail, bankDetails);
    const applicantName = formatApplicantName(detail.firstName, detail.lastName);
    const pdfBuffer = await generatePersonalfragebogenPdf({ applicantName, sections });

    // Skip missing documents (documentId null — never uploaded) and any
    // not-yet-confirmed upload (pending_upload — its Storage object isn't
    // guaranteed to exist/match, same DOWNLOADABLE_STATUSES boundary as
    // document-review-service.ts). Every other active status (uploaded,
    // verified, rejected) is included — office_get_applicant_documents
    // never returns a superseded document in the first place.
    const includedDocuments = detail.documents.filter(
      (item): item is typeof item & { documentId: string } =>
        item.documentId !== null && item.status !== null && item.status !== "pending_upload",
    );

    const storageRows = await loadOwnedDocumentStorageRows(
      applicantId,
      includedDocuments.map((item) => item.documentId),
    );
    const storageRowById = new Map(storageRows.map((row) => [row.id, row]));

    const zip = new JSZip();
    const documentsFolder = zip.folder(DOCUMENTS_FOLDER_NAME);
    if (!documentsFolder) {
      throw new Error("Failed to create Dokumente folder in export ZIP");
    }

    const supabase = createAdminClient();
    const usedDocumentNames = new Set<string>();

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
      const filename = dedupeFilename(row.original_filename, usedDocumentNames);
      documentsFolder.file(filename, fileBuffer);
    }

    const pdfFilename = buildPersonalfragebogenFilename(detail.firstName, detail.lastName);
    zip.file(pdfFilename, pdfBuffer);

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
    console.error("Failed to build export package (PDF/ZIP/document assembly)", {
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
