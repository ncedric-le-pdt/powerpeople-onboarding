import "server-only";
import JSZip from "jszip";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOfficeApplicantDetail } from "@/lib/office/applicant-detail-service";
import { getOfficeApplicantWorkflow } from "@/lib/office/applicant-workflow-service";
import {
  collectApplicantDocuments,
  dedupeFilename,
  DOCUMENTS_FOLDER_NAME,
} from "@/lib/office/applicant-export-service";
import { buildApplicantNameSegment, buildBatchExportZipFilename } from "@/lib/office/export-filename";
import {
  buildMitarbeiterdatenWorkbookBuffer,
  MITARBEITERDATEN_XLSX_FILENAME,
  type MitarbeiterdatenRow,
} from "@/lib/office/xlsx-export-builder";
import type { Branch } from "@/lib/data/branches";

const GENERIC_ERROR_MESSAGE = "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.";
const EMPTY_SELECTION_ERROR_MESSAGE = "Es wurde kein Bewerber ausgewählt.";
const STALE_SELECTION_ERROR_MESSAGE =
  "Die Auswahl enthält Bewerber:innen, die nicht mehr exportbereit sind. Bitte laden Sie die Seite neu und wählen Sie erneut aus.";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export type GenerateBatchApplicantExportResult =
  | { success: true; filename: string; zipBuffer: Buffer }
  | { success: false; error: string };

/** Breaks out of the content-assembly try/catch below without being mapped to the generic error message. */
class StaleSelectionError extends Error {}

/**
 * Generates the batch Office export package for a set of applicants:
 * one outer ZIP containing a per-applicant folder (Dokumente/ only when
 * that applicant actually has documents) plus Mitarbeiterdaten.xlsx at
 * the root — then records one applicant_export_history row per
 * applicant via office_record_batch_applicant_export, atomically.
 *
 * Required ordering (product decision, ticket correction #3): every
 * requested applicant is re-validated server-side *before* any content
 * is built (all-or-nothing — one stale applicant aborts the whole
 * batch, never a partial export); content (documents, then the XLSX)
 * is assembled and the outer ZIP buffer fully serialized *before*
 * history is ever recorded; history is recorded only once, atomically,
 * for every applicant in the batch, and only after that ZIP buffer
 * exists. A failure at any step before the final RPC call means no
 * history row is ever written for any applicant in the batch — same
 * "no orphan/partial row" guarantee generateApplicantExport already
 * gives the single-export path, extended here to N applicants at once
 * instead of simulated with manual per-row cleanup.
 *
 * requestedApplicantIds is untrusted browser input: deduplicated and
 * UUID-validated before anything else runs, then every id's current
 * workflow status is re-fetched from the database (never trusted from
 * client state) — exactly the same posture generateApplicantExport
 * already applies to a single applicantId, just checked for every
 * member of the set before proceeding.
 */
export async function generateBatchApplicantExport(
  requestedApplicantIds: string[],
  officeUserId: string,
  officeBranch: Branch,
): Promise<GenerateBatchApplicantExportResult> {
  if (!isValidUuid(officeUserId)) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const uniqueApplicantIds = Array.from(new Set(requestedApplicantIds));
  if (uniqueApplicantIds.length === 0 || uniqueApplicantIds.some((id) => !isValidUuid(id))) {
    return { success: false, error: EMPTY_SELECTION_ERROR_MESSAGE };
  }

  // All-or-nothing eligibility re-check, before any detail/document/XLSX
  // work happens — same "fast-fail before spending effort" shape as
  // generateApplicantExport's own workflow pre-check, just requiring
  // every member of the set to pass rather than a single applicantId.
  // getOfficeApplicantWorkflow returning null (no workflow row — never
  // started review, or the id doesn't correspond to a real applicant at
  // all) and a workflow whose status isn't 'export_ready' are both
  // treated as the same "not eligible" outcome, exactly like the
  // single-export path already does. A wrong-branch applicant id is
  // also indistinguishable from those — getOfficeApplicantWorkflow
  // raises the same "not found" outcome for it, which propagates and
  // aborts this whole batch before any Storage/ZIP work, exactly like
  // one bogus id in the selection already does today.
  const workflows = await Promise.all(uniqueApplicantIds.map((id) => getOfficeApplicantWorkflow(id, officeBranch)));
  const everyApplicantEligible = workflows.every((workflow) => workflow !== null && workflow.status === "export_ready");
  if (!everyApplicantEligible) {
    return { success: false, error: STALE_SELECTION_ERROR_MESSAGE };
  }

  // One clock read for the whole batch: the outer ZIP filename, every
  // XLSX row's "Exportiert am" column, and (implicitly, via that same
  // filename being what gets recorded) every history row this batch
  // eventually writes all agree on exactly the same instant.
  const exportedAt = new Date();
  const outerZipFilename = buildBatchExportZipFilename(exportedAt);

  let zipBuffer: Buffer;

  // Document/XLSX/ZIP assembly wrapped in one try/catch, same posture as
  // generateApplicantExport's own assembly block: neither jszip, exceljs,
  // nor Storage .download() are trusted not to throw, and no technical
  // detail from any of them may ever reach the browser-facing result.
  try {
    const detailResults = await Promise.all(
      uniqueApplicantIds.map((id) => getOfficeApplicantDetail(id, officeBranch)),
    );

    const zip = new JSZip();
    const usedFolderNames = new Set<string>();
    const xlsxRows: MitarbeiterdatenRow[] = [];

    for (const detailResult of detailResults) {
      if (detailResult.status === "not_found") {
        // Vanished between the eligibility re-check above and this load
        // — extremely unlikely (applicants are never deleted) and still
        // handled as a stale-selection abort, not a silent partial
        // export: no folder/XLSX row for this applicant, and — because
        // this throws out of the whole try block — none of the
        // applicants already processed earlier in this loop either.
        throw new StaleSelectionError();
      }
      const { detail } = detailResult;

      const folderName = dedupeFilename(
        buildApplicantNameSegment(detail.firstName, detail.lastName),
        usedFolderNames,
      );

      // Document-level failures (a single file that can't be downloaded)
      // follow the exact same skip-and-continue policy as the single-
      // export path (collectApplicantDocuments is the same function,
      // unmodified) — only a whole-applicant-level problem reaches this
      // try/catch's outer boundary. No meaningless empty folder is ever
      // created: Dokumente/ is added only when there's at least one
      // document to put in it.
      const collectedDocuments = await collectApplicantDocuments(detail.applicantId, detail.documents);
      if (collectedDocuments.length > 0) {
        const documentsFolder = zip.folder(`${folderName}/${DOCUMENTS_FOLDER_NAME}`);
        if (!documentsFolder) {
          throw new Error(`Failed to create ${DOCUMENTS_FOLDER_NAME} folder for ${folderName}`);
        }
        for (const document of collectedDocuments) {
          documentsFolder.file(document.filename, document.buffer);
        }
      }

      // Every successfully included applicant always gets an XLSX row,
      // regardless of whether they had any documents at all.
      xlsxRows.push({ detail, meta: { exportedAt, exportedFilename: outerZipFilename } });
    }

    const workbookBuffer = await buildMitarbeiterdatenWorkbookBuffer(xlsxRows);
    zip.file(MITARBEITERDATEN_XLSX_FILENAME, workbookBuffer);

    zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
  } catch (error) {
    if (error instanceof StaleSelectionError) {
      return { success: false, error: STALE_SELECTION_ERROR_MESSAGE };
    }
    console.error("Failed to build batch export package (ZIP/XLSX/document assembly)", {
      applicantCount: uniqueApplicantIds.length,
      name: error instanceof Error ? error.name : "UNKNOWN",
      message: error instanceof Error ? error.message : String(error),
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // History is recorded only now, atomically for every applicant in the
  // batch, after the ZIP buffer has fully, successfully been built.
  // office_record_batch_applicant_export re-validates export_ready for
  // every applicant one final time (the authoritative check — the
  // eligibility pass above is only a fast-fail optimization, exactly
  // like generateApplicantExport's own workflow pre-check vs.
  // office_record_applicant_export's own row-locked check) and rolls
  // back every row in this call if any single one fails, so a
  // late-breaking race (an applicant transitioning away from
  // export_ready during the potentially slow content-assembly step
  // above) still can never produce a partial history write.
  const supabaseAdmin = createAdminClient();
  const { error: rpcError } = await supabaseAdmin.rpc("office_record_batch_applicant_export", {
    p_applicant_ids: uniqueApplicantIds,
    p_office_user_id: officeUserId,
    p_generated_filename: outerZipFilename,
    p_office_branch: officeBranch,
  });

  if (rpcError) {
    console.error("Failed to record batch applicant export", { code: rpcError.code ?? "UNKNOWN" });
    if (rpcError.code === "P0003") {
      return { success: false, error: STALE_SELECTION_ERROR_MESSAGE };
    }
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return { success: true, filename: outerZipFilename, zipBuffer };
}
