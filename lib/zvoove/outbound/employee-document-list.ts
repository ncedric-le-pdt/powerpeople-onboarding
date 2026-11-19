import "server-only";
import { zvooveGet } from "../http-client";
import { failureFields, type ListIssue, type ZvooveFailureFields } from "../failure-fields";
import { employeeDocumentsPagedResponseSchema, type EmployeeDocumentEntry } from "./schemas/employee-document";

// Complete read of GET /temp-staffing-de/v5/employees/{id}/documents.
//
// The endpoint is PAGED and PageNumber is ZERO-based (omitted = page 0, default PageSize 40; confirmed against
// production on 2026-11-18: an employee with 47 records answers totalPages 2). The list is the before/after source
// of the upload reconciliation, where a record that is not seen can mean a blind repeat upload (zvoove has no
// delete and no idempotency key). So the read is all-or-nothing:
//   * it starts at PageNumber=0 and reads every page the first page announces;
//   * every page must echo the requested PageNumber and PageSize, and agree with the first page on
//     totalPages/totalRecords, which must be consistent with each other;
//   * every page must hold exactly the number of records its position implies, the total must equal
//     totalRecords, and no (contactId, contactDbId) may appear twice;
//   * a failed, unparsable or inconsistent page, or more than MAX_PAGES pages, fails the WHOLE read.
// A failed read never returns partial data. Callers treat it as "unknown": before an upload that means no upload,
// after an uncertain upload that means reconciliation_required.

export const EMPLOYEE_DOCUMENT_PAGE_SIZE = 40;
/** 50 pages x 40 = 2000 documents; an employee beyond that cannot be proven complete here and fails closed. */
export const EMPLOYEE_DOCUMENT_MAX_PAGES = 50;

export type DocumentIdentity = { contactId: number; contactDbId: number };

export type EmployeeDocumentListResult =
  | { ok: true; data: DocumentIdentity[] }
  | { ok: false; failure: ZvooveFailureFields };

/** A listed document with the file name zvoove reports for it (null when the record has none). */
export type EmployeeDocumentListEntry = DocumentIdentity & { fileName: string | null };

export type EmployeeDocumentEntriesResult =
  | { ok: true; data: EmployeeDocumentListEntry[] }
  | { ok: false; failure: ZvooveFailureFields };

function toEntry(entry: EmployeeDocumentEntry): EmployeeDocumentListEntry | null {
  if (entry.contactId === null || entry.contactId === undefined || entry.contactDbId === null || entry.contactDbId === undefined) {
    return null;
  }
  return { contactId: entry.contactId, contactDbId: entry.contactDbId, fileName: entry.fileName ?? null };
}

function incomplete(issue: ListIssue, page: number, totalPages?: number): { ok: false; failure: ZvooveFailureFields } {
  const failure: ZvooveFailureFields = { errorCode: "invalid_response", listIssue: issue, listPage: page };
  if (totalPages !== undefined) failure.listTotalPages = totalPages;
  return { ok: false, failure };
}

export async function readAllEmployeeDocuments(employeeResourceId: string): Promise<EmployeeDocumentListResult> {
  const result = await readAllEmployeeDocumentEntries(employeeResourceId);
  return result.ok ? { ok: true, data: result.data.map(({ contactId, contactDbId }) => ({ contactId, contactDbId })) } : result;
}

/** The same complete, fail-closed read as readAllEmployeeDocuments, keeping the reported file name of each record. */
export async function readAllEmployeeDocumentEntries(employeeResourceId: string): Promise<EmployeeDocumentEntriesResult> {
  const base = `/temp-staffing-de/v5/employees/${encodeURIComponent(employeeResourceId)}/documents`;
  const identities: EmployeeDocumentListEntry[] = [];
  const seen = new Set<string>();
  let rawCount = 0;
  let totalPages = 1;
  let totalRecords = 0;
  let announcedPages = 0;

  for (let page = 0; page < totalPages; page += 1) {
    const response = await zvooveGet(`${base}?PageNumber=${page}&PageSize=${EMPLOYEE_DOCUMENT_PAGE_SIZE}`);
    if (!response.success) {
      return { ok: false, failure: { ...failureFields(response.error), listIssue: "page_failed", listPage: page, listTotalPages: totalPages } };
    }
    const parsed = employeeDocumentsPagedResponseSchema.safeParse(response.data);
    if (!parsed.success) return incomplete("invalid_page", page, page === 0 ? undefined : totalPages);
    const { metadata } = parsed.data;
    const data = parsed.data.data ?? [];

    // The page must be the one asked for, with the size asked for.
    if (metadata.pageNumber !== page || metadata.pageSize !== EMPLOYEE_DOCUMENT_PAGE_SIZE) {
      return incomplete("metadata_inconsistent", page, page === 0 ? undefined : totalPages);
    }

    if (page === 0) {
      totalRecords = metadata.totalRecords;
      const expectedPages = Math.ceil(totalRecords / EMPLOYEE_DOCUMENT_PAGE_SIZE);
      // An empty list may announce 0 or 1 page; otherwise totalPages must follow from totalRecords.
      const announcedOk = totalRecords === 0 ? metadata.totalPages <= 1 : metadata.totalPages === expectedPages;
      if (!announcedOk) return incomplete("metadata_inconsistent", page);
      if (metadata.totalPages > EMPLOYEE_DOCUMENT_MAX_PAGES) return incomplete("too_many_pages", page, metadata.totalPages);
      announcedPages = metadata.totalPages;
      totalPages = Math.max(metadata.totalPages, 1);
    } else if (metadata.totalPages !== announcedPages || metadata.totalRecords !== totalRecords) {
      // The list changed while it was being read (or the server contradicts itself): never trust a mix of states.
      return incomplete("metadata_inconsistent", page, totalPages);
    }

    // Exactly as many records as this position implies: a full page, or the remainder on the last one.
    const expectedOnPage = Math.min(EMPLOYEE_DOCUMENT_PAGE_SIZE, Math.max(0, totalRecords - page * EMPLOYEE_DOCUMENT_PAGE_SIZE));
    if (data.length !== expectedOnPage) return incomplete("count_mismatch", page, totalPages);
    rawCount += data.length;

    for (const entry of data) {
      const identity = toEntry(entry);
      if (identity === null) continue; // not comparable; counted above, never matched
      const key = `${identity.contactId}#${identity.contactDbId}`;
      if (seen.has(key)) return incomplete("duplicate_records", page, totalPages);
      seen.add(key);
      identities.push(identity);
    }
  }

  if (rawCount !== totalRecords) return incomplete("count_mismatch", totalPages - 1, totalPages);
  return { ok: true, data: identities };
}
