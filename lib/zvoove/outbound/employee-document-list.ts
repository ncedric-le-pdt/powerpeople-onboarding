import "server-only";
import { zvooveGet } from "../http-client";
import { failureFields, type ZvooveFailureFields } from "../failure-fields";
import { employeeDocumentsPageSchema, type EmployeeDocumentEntry } from "./schemas/employee-document";

// Complete, verified read of an employee's zvoove document list: GET /temp-staffing-de/v5/employees/{id}/documents.
//
// Live finding (read-only checks, 2026-11-18): PageNumber is ZERO-based and an omitted PageSize defaults to 40, so a
// single un-paged read silently misses every record beyond the first 40 (an employee with 47 documents showed 40).
// Everything that decides "is this file already there / which file is new" depends on this list, so it is read page
// by page from PageNumber=0 and only returned when it is PROVEN complete and consistent. In every other case the
// caller gets a failure, which every existing caller already treats as "unknown": nothing is uploaded on it and no
// ambiguous write is resolved by it.
//
// Reject (fail closed) when:
//   * any page request fails (network, timeout, 4xx/5xx, unparsable body): a half-read list is never returned;
//   * a page has no pagination metadata, or echoes a different PageNumber;
//   * the page size is not a positive integer no larger than the one requested;
//   * totalRecords/totalPages/pageSize change between pages (the list moved while it was being read);
//   * totalPages does not match totalRecords and the page size, or a page holds the wrong number of records;
//   * the same file identity (contactId/contactDbId) appears twice (a record crossed a page boundary);
//   * the total number of records read differs from totalRecords, or the list needs more than MAX_PAGES pages.
//
// GET only. It changes nothing in zvoove.

export const EMPLOYEE_DOCUMENTS_PAGE_SIZE = 40;
export const EMPLOYEE_DOCUMENTS_MAX_PAGES = 50;

export type EmployeeDocumentIdentity = { contactId: number; contactDbId: number };

export type EmployeeDocumentListResult =
  | { ok: true; identities: EmployeeDocumentIdentity[]; totalRecords: number }
  | { ok: false; failure: ZvooveFailureFields };

const INCONSISTENT: EmployeeDocumentListResult = { ok: false, failure: { errorCode: "invalid_response" } };

function toIdentity(entry: EmployeeDocumentEntry): EmployeeDocumentIdentity | null {
  if (entry.contactId === null || entry.contactId === undefined || entry.contactDbId === null || entry.contactDbId === undefined) {
    return null;
  }
  return { contactId: entry.contactId, contactDbId: entry.contactDbId };
}

export async function readAllEmployeeDocuments(employeeResourceId: string): Promise<EmployeeDocumentListResult> {
  const base = `/temp-staffing-de/v5/employees/${encodeURIComponent(employeeResourceId)}/documents`;
  const identities: EmployeeDocumentIdentity[] = [];
  const seen = new Set<string>();
  let recordsRead = 0;
  let pageSize = EMPLOYEE_DOCUMENTS_PAGE_SIZE;
  let totalPages = 1;
  let totalRecords = 0;

  for (let page = 0; page < totalPages; page++) {
    if (page >= EMPLOYEE_DOCUMENTS_MAX_PAGES) return INCONSISTENT;
    const response = await zvooveGet(`${base}?PageNumber=${page}&PageSize=${pageSize}`);
    if (!response.success) return { ok: false, failure: failureFields(response.error) };
    const parsed = employeeDocumentsPageSchema.safeParse(response.data);
    if (!parsed.success) return INCONSISTENT;
    const { metadata, data } = parsed.data;
    const entries = data ?? [];

    if (metadata.pageNumber !== page) return INCONSISTENT;
    if (page === 0) {
      // The first page fixes the page size (the server may clamp it) and the totals the rest must repeat.
      if (metadata.pageSize > pageSize) return INCONSISTENT;
      pageSize = metadata.pageSize;
      totalPages = metadata.totalPages;
      totalRecords = metadata.totalRecords;
      const expectedPages = totalRecords === 0 ? 0 : Math.ceil(totalRecords / pageSize);
      const pagesConsistent = totalRecords === 0 ? totalPages <= 1 : totalPages === expectedPages;
      if (!pagesConsistent) return INCONSISTENT;
      if (totalPages > EMPLOYEE_DOCUMENTS_MAX_PAGES) return INCONSISTENT;
      totalPages = Math.max(totalPages, 1);
    } else if (metadata.pageSize !== pageSize || metadata.totalRecords !== totalRecords || metadata.totalPages !== totalPages) {
      return INCONSISTENT;
    }

    const expectedOnPage = Math.max(0, Math.min(pageSize, totalRecords - page * pageSize));
    if (entries.length !== expectedOnPage) return INCONSISTENT;

    for (const entry of entries) {
      recordsRead += 1;
      const identity = toIdentity(entry);
      if (identity === null) continue;
      const key = `${identity.contactId}#${identity.contactDbId}`;
      if (seen.has(key)) return INCONSISTENT;
      seen.add(key);
      identities.push(identity);
    }
  }

  if (recordsRead !== totalRecords) return INCONSISTENT;
  return { ok: true, identities, totalRecords };
}
