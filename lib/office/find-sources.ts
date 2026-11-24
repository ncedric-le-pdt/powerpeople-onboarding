import "server-only";
import type { Branch } from "@/lib/data/branches";
import { allPages, computeMatches, FIND_FETCH_PAGE_SIZE, type FindRow } from "@/lib/office/find-core";
import type { FindMatch } from "@/lib/office/find-types";
import { getOfficeDocumentUpdateQueue } from "@/lib/office/dashboard-service";
import { listOfficeDocumentReminderHistory } from "@/lib/office/document-reminder-service";
import { listOfficeExportActivity } from "@/lib/office/export-history-service";
import { APPLICANT_LIST_PAGE_SIZE, parseApplicantListParams } from "@/lib/office/applicant-list-params";
import { listOfficeApplicants } from "@/lib/office/applicants-list-service";
import { listOfficeInvitations, INVITATION_PAGE_SIZE } from "@/lib/office/invitations-service";
import { parseOfficeInvitationListParams } from "@/lib/office/invitation-list-params";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { ARCHIVE_PAGE_SIZE, listArchivedApplicants, parseArchiveListParams } from "@/lib/office/archive-service";

type Source = {
  pageSize: number;
  rows: (branch: Branch, params: Record<string, string>) => Promise<FindRow[]>;
  /** Tables whose own search is richer than names: ids the table's search RPC finds for the term. */
  matchIds?: (branch: Branch, term: string, params: Record<string, string>) => Promise<Set<string>>;
};

const APPLICANT_FILTER_KEYS = ["search", "status", "currentStatus", "workflowStatus", "sort", "dir", "ansicht"] as const;

function applicantFilters(params: Record<string, string>) {
  const raw: Record<string, string> = {};
  for (const key of APPLICANT_FILTER_KEYS) if (params[key]) raw[key] = params[key];
  return parseApplicantListParams(raw);
}

function toApplicantFilters(p: ReturnType<typeof parseApplicantListParams>, search: string | null) {
  return {
    search,
    status: p.status,
    currentStatus: p.currentStatus,
    workflowStatus: p.workflowStatus,
    operationalView: p.view ?? ("active" as const),
    sortBy: p.sortBy,
    sortDir: p.sortDir,
    pageSize: FIND_FETCH_PAGE_SIZE,
  };
}

const SOURCES: Record<string, Source> = {
  // Bewerber:innen: rows are the list exactly as displayed (filters, sort, current text filter); a match is whatever
  // the list's own search (name, e-mail, Personalnummer) finds for the term under the same filters.
  applicants: {
    pageSize: APPLICANT_LIST_PAGE_SIZE,
    rows: async (branch, params) => {
      const p = applicantFilters(params);
      return (await allPages((page) => listOfficeApplicants(branch, { ...toApplicantFilters(p, p.search), page }))).map((i) => ({
        id: i.applicantId,
        firstName: i.firstName,
        lastName: i.lastName,
      }));
    },
    matchIds: async (branch, term, params) => {
      const p = applicantFilters(params);
      const hits = await allPages((page) => listOfficeApplicants(branch, { ...toApplicantFilters(p, term), page }));
      return new Set(hits.map((i) => i.applicantId));
    },
  },
  invitations: {
    pageSize: INVITATION_PAGE_SIZE,
    rows: async (branch, params) => {
      const p = parseOfficeInvitationListParams({ q: params.q, category: params.category, view: params.view });
      return (await allPages((page) => listOfficeInvitations(branch, { ...p, page }, FIND_FETCH_PAGE_SIZE))).map((i) => ({
        id: i.inboundCandidateId,
        firstName: i.firstName,
        lastName: i.lastName,
        label: formatApplicantName(i.firstName, i.lastName) || "Kandidat:in",
      }));
    },
    matchIds: async (branch, term, params) => {
      const p = parseOfficeInvitationListParams({ category: params.category, view: params.view });
      const hits = await allPages((page) => listOfficeInvitations(branch, { ...p, search: term, page }, FIND_FETCH_PAGE_SIZE));
      return new Set(hits.map((i) => i.inboundCandidateId));
    },
  },
  updates: {
    pageSize: 25,
    rows: async (branch) =>
      (await getOfficeDocumentUpdateQueue(branch)).map((i) => ({ id: i.applicantId, firstName: i.firstName, lastName: i.lastName })),
  },
  communication: {
    pageSize: 25,
    rows: async (branch) =>
      (await allPages((p) => listOfficeDocumentReminderHistory(branch, p, FIND_FETCH_PAGE_SIZE))).map((i) => ({
        id: i.reminderId,
        firstName: i.firstName,
        lastName: i.lastName,
      })),
  },
  export: {
    pageSize: 25,
    rows: async (branch) =>
      (await allPages((p) => listOfficeExportActivity(branch, p, FIND_FETCH_PAGE_SIZE))).map((i) => ({
        id: i.entryId,
        firstName: i.firstName,
        lastName: i.lastName,
      })),
  },
  archive: {
    pageSize: ARCHIVE_PAGE_SIZE,
    rows: async (branch, params) => {
      const base = parseArchiveListParams({ view: params.view, outcome: params.outcome });
      // the archive list is fixed at ARCHIVE_PAGE_SIZE per page, so its pages are read one by one
      return (await allPages((page) => listArchivedApplicants(branch, { ...base, search: null, page }))).map((i) => ({
        id: i.applicantId,
        firstName: i.firstName,
        lastName: i.lastName,
      }));
    },
  },
};

export function isFindSource(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(SOURCES, name);
}

/**
 * All matches of `term` in the complete, ordered dataset the authorized user sees for one table, each with the page
 * it is displayed on. Computed from the same RPCs that render the table, so a match always exists as a row.
 */
export async function findMatches(
  source: string,
  branch: Branch,
  term: string,
  params: Record<string, string>,
): Promise<{ matches: FindMatch[]; total: number; truncated: boolean }> {
  const def = SOURCES[source];
  const [rows, ids] = await Promise.all([def.rows(branch, params), def.matchIds ? def.matchIds(branch, term, params) : undefined]);
  return computeMatches(rows, def.pageSize, term, ids);
}
