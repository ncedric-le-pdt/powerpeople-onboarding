import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  ARCHIVE_PAGE_SIZE,
  toArchivedApplicantItem,
  type ArchiveListParams,
  type ArchiveListRow,
  type ArchiveOutcomeFilter,
  type ArchiveOverview,
  type ArchivedApplicantItem,
} from "@/lib/office/archive-service";
import {
  mapDetailRow,
  mapDocumentRow,
  type OfficeApplicantDetail,
  type OfficeApplicantDocumentItem,
  type OfficeGetApplicantDetailRpcRow,
  type OfficeGetApplicantDocumentsRpcRow,
} from "@/lib/office/applicant-detail-service";

// Lohn reads of the existing applicant lifecycle (Archiv, Aufbewahrung, Löschprüfung). Every function calls a
// lohn_* wrapper RPC with only the Lohn user id of the verified session: the database resolves the branch from
// lohn_users (42501 for a non-Lohn id), delegates to the Office lifecycle functions and drops what Lohn does not
// need (names of Office staff in the review history; the social-security number). There is no write path.

export const LOHN_ARCHIVE_PATH = "/lohn/archive";

/** Branch-scoped archive list for the Lohn user. Throws on infrastructure failure. */
export async function listLohnArchivedApplicants(
  lohnUserId: string,
  params: ArchiveListParams,
  pageSize: number = ARCHIVE_PAGE_SIZE,
): Promise<{ items: ArchivedApplicantItem[]; totalCount: number }> {
  const { data, error } = await createAdminClient().rpc("lohn_list_archived_applicants", {
    p_lohn_user_id: lohnUserId,
    p_search: params.search,
    p_operational_outcome: params.outcome,
    p_page: params.page,
    p_page_size: pageSize,
    p_view: params.view,
  });
  if (error) {
    console.error("Failed to list lohn archived applicants", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to list lohn archived applicants");
  }
  const rows = data as { items: ArchiveListRow[]; total_count: number | string }[] | null;
  const row = rows?.length === 1 ? rows[0] : undefined;
  if (!row || !Array.isArray(row.items)) {
    console.error("Failed to list lohn archived applicants", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to list lohn archived applicants");
  }
  return { items: row.items.map(toArchivedApplicantItem), totalCount: Number(row.total_count) };
}

/** The three count boxes (same database scope as the tables). Called without filters it is the sidebar badge source. */
export async function getLohnArchiveOverview(
  lohnUserId: string,
  filters: { search: string | null; outcome: ArchiveOutcomeFilter | null } = { search: null, outcome: null },
): Promise<ArchiveOverview> {
  const { data, error } = await createAdminClient().rpc("lohn_get_archive_overview", {
    p_lohn_user_id: lohnUserId,
    p_search: filters.search,
    p_operational_outcome: filters.outcome,
  });
  if (error) {
    console.error("Failed to load lohn archive overview", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn archive overview");
  }
  const row = (
    data as { archive_total: number | string; retention_total: number | string; deletion_review_total: number | string }[] | null
  )?.[0];
  if (!row) {
    console.error("Failed to load lohn archive overview", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load lohn archive overview");
  }
  return {
    archiveTotal: Number(row.archive_total),
    retentionTotal: Number(row.retention_total),
    deletionReviewTotal: Number(row.deletion_review_total),
  };
}

export type LohnArchivedApplicantDetail = {
  /** The list item the tables show for this person (lifecycle location, issues, review history). */
  archive: ArchivedApplicantItem;
  /** Identity, contact, employment, declarations, bank and tax data. The social-security number is always null. */
  detail: OfficeApplicantDetail;
  documents: OfficeApplicantDocumentItem[];
};

export type LohnArchivedApplicantDetailResult =
  | { status: "found"; applicant: LohnArchivedApplicantDetail }
  | { status: "not_found" };

/** not_found covers a missing applicant, one that is not archived and one of another branch (P0002). */
export async function getLohnArchivedApplicantDetail(
  lohnUserId: string,
  applicantId: string,
): Promise<LohnArchivedApplicantDetailResult> {
  const { data, error } = await createAdminClient().rpc("lohn_get_archived_applicant_detail", {
    p_lohn_user_id: lohnUserId,
    p_applicant_id: applicantId,
  });
  if (error) {
    if (error.code === "P0002") return { status: "not_found" };
    console.error("Failed to load lohn archived applicant", { code: error.code ?? "UNKNOWN" });
    throw new Error("Failed to load lohn archived applicant");
  }
  const row = (
    data as { archive_item: ArchiveListRow; detail: Record<string, unknown> | null; documents: OfficeGetApplicantDocumentsRpcRow[] }[] | null
  )?.[0];
  if (!row || !row.archive_item || !row.detail) {
    console.error("Failed to load lohn archived applicant", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error("Failed to load lohn archived applicant");
  }
  const archive = toArchivedApplicantItem(row.archive_item);
  // IBAN, account holder and tax data come from the wrapper, which released them only after resolving the
  // caller's branch and the applicant's archived state. The social-security number is not part of this view:
  // the wrapper removes it and the mapper is given null regardless, so it can never reach the page.
  const mapped = mapDetailRow({
    ...(row.detail as OfficeGetApplicantDetailRpcRow),
    social_security_number: null,
  });
  return {
    status: "found",
    applicant: {
      archive,
      detail: {
        ...mapped,
        archivedAt: archive.archivedAt,
        lifecycleStage: archive.lifecycleStage,
        remainingArchiveDays: archive.remainingArchiveDays,
        archiveSource: archive.archiveSource,
        archiveReason: archive.archiveReason,
        documents: [],
      },
      documents: (row.documents ?? []).map(mapDocumentRow),
    },
  };
}
