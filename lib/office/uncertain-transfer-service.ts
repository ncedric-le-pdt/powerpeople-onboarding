import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/data/branches";
import type { UncertainTransferTimes } from "@/lib/office/attestation-window";

type ExportRow = {
  applicant_document_id: string | null;
  submission_receipt_id: string | null;
  sha256_checksum: string;
  created_at: string;
};

function later(current: string | undefined, candidate: string): string {
  return current === undefined || new Date(candidate).getTime() > new Date(current).getTime() ? candidate : current;
}

/**
 * When each uncertain Zvoove transfer of one applicant was recorded, so the
 * Office UI can explain the 10-minute wait before "Datei fehlt in zvoove".
 * Display only: the database re-checks the age on every attestation.
 *
 * Read-only, branch-checked, and limited to the applicant's CURRENT Zvoove
 * target. A combined front/back upload is reported for both of its source
 * documents. Where several uncertain rows cover one document, the latest
 * wins (the conservative, later unlock time). Returns null on any failure
 * (logged with the error code only); the UI then simply does not gate.
 */
export async function getOfficeUncertainTransferTimes(
  applicantId: string,
  officeBranch: Branch,
  receiptId: string | null,
): Promise<UncertainTransferTimes | null> {
  try {
    const supabase = createAdminClient();

    const profile = await supabase
      .from("applicant_profiles")
      .select("applicant_id")
      .eq("applicant_id", applicantId)
      .eq("branch", officeBranch)
      .maybeSingle();
    if (profile.error || !profile.data) return null;

    const link = await supabase
      .from("zvoove_links")
      .select("resource_type, zvoove_resource_id")
      .eq("applicant_id", applicantId)
      .maybeSingle();
    if (link.error || !link.data) return null;

    const serverNow = new Date().toISOString();
    const documents: Record<string, string> = {};
    let receipt: string | null = null;

    const documentRows = await supabase
      .from("applicant_zvoove_document_exports")
      .select("applicant_document_id, submission_receipt_id, sha256_checksum, created_at, applicant_documents!inner(applicant_id)")
      .eq("status", "reconciliation_required")
      .eq("resolved_resource_type", link.data.resource_type)
      .eq("resolved_resource_id", link.data.zvoove_resource_id)
      .eq("applicant_documents.applicant_id", applicantId);
    if (documentRows.error) {
      console.error("Failed to load uncertain transfer times", { code: documentRows.error.code ?? "UNKNOWN" });
      return null;
    }
    const rows = (documentRows.data ?? []) as unknown as ExportRow[];

    const anchors = rows.flatMap((row) => (row.applicant_document_id ? [row.applicant_document_id] : []));
    const sources = anchors.length
      ? await supabase
          .from("applicant_zvoove_document_export_sources")
          .select("anchor_document_id, combined_checksum, source_document_id")
          .in("anchor_document_id", anchors)
      : { data: [], error: null };
    if (sources.error) {
      console.error("Failed to load uncertain transfer times", { code: sources.error.code ?? "UNKNOWN" });
      return null;
    }

    for (const row of rows) {
      if (!row.applicant_document_id) continue;
      documents[row.applicant_document_id] = later(documents[row.applicant_document_id], row.created_at);
      for (const source of sources.data ?? []) {
        if (source.anchor_document_id === row.applicant_document_id && source.combined_checksum === row.sha256_checksum) {
          documents[source.source_document_id] = later(documents[source.source_document_id], row.created_at);
        }
      }
    }

    if (receiptId) {
      const receiptRows = await supabase
        .from("applicant_zvoove_document_exports")
        .select("created_at")
        .eq("submission_receipt_id", receiptId)
        .eq("status", "reconciliation_required")
        .eq("resolved_resource_type", link.data.resource_type)
        .eq("resolved_resource_id", link.data.zvoove_resource_id);
      if (receiptRows.error) {
        console.error("Failed to load uncertain transfer times", { code: receiptRows.error.code ?? "UNKNOWN" });
        return null;
      }
      for (const row of receiptRows.data ?? []) receipt = later(receipt ?? undefined, row.created_at);
    }

    return { serverNow, documents, receipt };
  } catch {
    console.error("Failed to load uncertain transfer times", { code: "UNEXPECTED" });
    return null;
  }
}
