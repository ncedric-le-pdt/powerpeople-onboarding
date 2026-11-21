"use server";

import { z } from "zod";
import { verifyOfficeSession } from "@/lib/office/session";
import { executeManualOshExport, previewManualOshExport } from "@/lib/zvoove/outbound/osh-manual-service";
import {
  MANUAL_OSH_MAX,
  type ManualOshOutcome,
  type ManualOshPreviewRowView,
  type ManualOshResultRowView,
} from "@/lib/office/belehrung-osh-manual-types";

const NOT_AUTHORIZED = "Diese Aktion ist nicht verfügbar. Bitte melden Sie sich erneut an.";
const GENERIC_ERROR = "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut.";
const GATE_CLOSED = "Die Übertragung an zvoove ist derzeit nicht aktiviert. Es wurde nichts gesendet.";

// Ids from the browser are validated here, before anything else. The branch and the Office user come ONLY
// from the verified session; the database then re-checks that every record belongs to that branch.
const exportIdsSchema = z.array(z.uuid()).min(1).max(MANUAL_OSH_MAX);

export type PreviewOshExportActionResult =
  | { success: true; gateOpen: boolean; rows: ManualOshPreviewRowView[] }
  | { success: false; error: string };

/** Read-only review step: what a manual run would do per record, and why not. */
export async function previewOshExportAction(exportIds: string[]): Promise<PreviewOshExportActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };
  const ids = exportIdsSchema.safeParse(exportIds);
  if (!ids.success) return { success: false, error: GENERIC_ERROR };
  try {
    const preview = await previewManualOshExport(session.branch, ids.data);
    if (typeof preview === "string") return { success: false, error: GENERIC_ERROR };
    return {
      success: true,
      gateOpen: preview.gateOpen,
      rows: preview.rows.map((r) => ({
        exportId: r.exportId,
        state: r.state,
        blockReason: r.blockReason,
        automaticAttemptsExhausted: r.automaticAttemptsExhausted,
      })),
    };
  } catch {
    return { success: false, error: GENERIC_ERROR };
  }
}

export type ExecuteOshExportActionResult =
  | { success: true; rows: ManualOshResultRowView[] }
  | { success: false; error: string };

/** Executes the confirmed manual run through the same exporter and ledger as the timer. */
export async function executeOshExportAction(input: { exportIds: string[]; confirmed: boolean }): Promise<ExecuteOshExportActionResult> {
  const session = await verifyOfficeSession();
  if (!session.valid) return { success: false, error: NOT_AUTHORIZED };
  const ids = exportIdsSchema.safeParse(input?.exportIds);
  if (!ids.success || input?.confirmed !== true) return { success: false, error: GENERIC_ERROR };
  try {
    const result = await executeManualOshExport({
      branch: session.branch,
      actorUserId: session.userId,
      exportIds: ids.data,
      confirmed: true,
    });
    if (result.status === "gate_closed") return { success: false, error: GATE_CLOSED };
    if (result.status !== "done") return { success: false, error: GENERIC_ERROR };
    return {
      success: true,
      rows: result.results.map((r) => ({ exportId: r.exportId, outcome: r.outcome as ManualOshOutcome, action: r.action, audited: r.audited })),
    };
  } catch {
    return { success: false, error: GENERIC_ERROR };
  }
}
