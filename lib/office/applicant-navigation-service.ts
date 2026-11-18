import "server-only";
import { APPLICANT_LIST_PAGE_SIZE, type ApplicantListParams } from "@/lib/office/applicant-list-params";
import { listOfficeApplicants, type OfficeApplicantListResult } from "@/lib/office/applicants-list-service";
import { getOfficeDashboardSummary, listOfficeDashboardNewApplicants } from "@/lib/office/dashboard-service";
import {
  buildApplicantDetailHref,
  type ApplicantNavigationContext,
  type ApplicantNavigationDashboardSource,
} from "@/lib/office/applicant-navigation";
import type { Branch } from "@/lib/data/branches";

export type OfficeApplicantNavigation = {
  previousHref: string | null;
  nextHref: string | null;
  /** 1-based position of the current applicant in its list, or null when it is no longer part of that list. */
  position: number | null;
  totalCount: number;
};

type Neighbor = { applicantId: string; index: number };

/**
 * Picks the neighbor indexes around the current applicant. When the
 * applicant is still in the list, its real index wins over the URL's
 * position hint (the list may have shifted since it was opened). When it
 * has left the list — typically because Office just changed its workflow
 * status while viewing it — the hint is where it used to be, so the
 * applicant that moved up into that slot is "next" and the one before it
 * is "previous".
 */
function neighborIndexes(foundIndex: number, positionHint: number) {
  if (foundIndex >= 0) {
    return { previous: foundIndex - 1, next: foundIndex + 1, position: foundIndex + 1 };
  }
  return { previous: positionHint - 1, next: positionHint, position: null };
}

async function resolveListNavigation(
  applicantId: string,
  officeBranch: Branch,
  list: ApplicantListParams,
  positionHint: number,
): Promise<OfficeApplicantNavigation> {
  const pageSize = APPLICANT_LIST_PAGE_SIZE;
  const pages = new Map<number, Promise<OfficeApplicantListResult>>();
  // Same filters/sort as the list page and the same branch-scoped RPC —
  // Previous/Next can only ever reach an applicant the list itself
  // would have shown this Office user.
  const loadPage = (page: number) => {
    let result = pages.get(page);
    if (!result) {
      result = listOfficeApplicants(officeBranch, {
        search: list.search,
        status: list.status,
        currentStatus: list.currentStatus,
        workflowStatus: list.workflowStatus,
        operationalView: list.view ?? "active",
        sortBy: list.sortBy,
        sortDir: list.sortDir,
        page,
        pageSize,
      });
      pages.set(page, result);
    }
    return result;
  };

  const current = await loadPage(list.page);
  const offset = (list.page - 1) * pageSize;
  const foundIndex = current.items.findIndex((item) => item.applicantId === applicantId);
  const indexes = neighborIndexes(foundIndex < 0 ? -1 : offset + foundIndex, offset + positionHint);
  const totalCount = current.totalCount;

  const neighborAt = async (index: number): Promise<Neighbor | null> => {
    if (index < 0 || index >= totalCount) return null;
    const page = Math.floor(index / pageSize) + 1;
    const item = (await loadPage(page)).items[index - (page - 1) * pageSize];
    if (!item || item.applicantId === applicantId) return null;
    return { applicantId: item.applicantId, index };
  };

  const [previous, next] = await Promise.all([neighborAt(indexes.previous), neighborAt(indexes.next)]);
  const hrefFor = (neighbor: Neighbor | null) => {
    if (!neighbor) return null;
    const page = Math.floor(neighbor.index / pageSize) + 1;
    return buildApplicantDetailHref(neighbor.applicantId, {
      source: "list",
      list: { ...list, page },
      position: neighbor.index - (page - 1) * pageSize,
    });
  };

  return {
    previousHref: hrefFor(previous),
    nextHref: hrefFor(next),
    position: indexes.position,
    totalCount,
  };
}

async function resolveDashboardNavigation(
  applicantId: string,
  officeBranch: Branch,
  source: ApplicantNavigationDashboardSource,
  positionHint: number,
): Promise<OfficeApplicantNavigation> {
  // The same branch-scoped RPC the dashboard itself renders from, so
  // the order matches the section the user clicked in.
  let ids: string[];
  if (source === "dashboard-new") {
    ids = (await listOfficeDashboardNewApplicants(officeBranch)).map((item) => item.applicantId);
  } else {
    const summary = await getOfficeDashboardSummary(officeBranch);
    const items = source === "dashboard-export-ready" ? summary.exportReadyApplicants : summary.exportedApplicants;
    ids = items.map((item) => item.applicantId);
  }
  const indexes = neighborIndexes(ids.indexOf(applicantId), positionHint);

  const hrefAt = (index: number) => {
    const neighborId = index >= 0 ? ids[index] : undefined;
    if (!neighborId || neighborId === applicantId) return null;
    return buildApplicantDetailHref(neighborId, { source, position: index });
  };

  return {
    previousHref: hrefAt(indexes.previous),
    nextHref: hrefAt(indexes.next),
    position: indexes.position,
    totalCount: ids.length,
  };
}

/**
 * Resolves Previous/Next for the applicant detail page, entirely
 * server-side: the context from the URL only says *which* list to walk;
 * the neighbors themselves always come from a fresh call to the same
 * branch-scoped RPC that list is rendered from, with the branch taken
 * from the verified Office session — never from the URL. Only neighbor
 * applicant IDs leave this function (inside hrefs), no other applicant
 * data.
 *
 * Throws on an RPC failure, like the services it calls; the detail
 * page decides how to degrade.
 */
export async function getOfficeApplicantNavigation(
  applicantId: string,
  officeBranch: Branch,
  context: ApplicantNavigationContext,
): Promise<OfficeApplicantNavigation> {
  if (context.source === "list") {
    return resolveListNavigation(applicantId, officeBranch, context.list, context.position);
  }
  if ("page" in context) {
    throw new Error("This navigation context has no Previous/Next");
  }
  return resolveDashboardNavigation(applicantId, officeBranch, context.source, context.position);
}
