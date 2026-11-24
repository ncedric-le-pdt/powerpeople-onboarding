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
//   * every page must hold exactly the number of ROWS its position implies, and the rows must add up to
//     totalRecords (these checks are on raw rows, before any file-level interpretation);
//   * a failed, unparsable or inconsistent page, or more than MAX_PAGES pages, fails the WHOLE read.
//
// ROWS vs FILES. The endpoint returns one row per file AND document group (observed 2026-11-24 on a converted
// employee: totalRecords 9 = 9 rows, 8 distinct files; two rows with the same contactId/contactDbId differed only in
// documentGroupId / documentGroupName). So once the paging has been proven complete, rows are folded into files:
//   * rows are keyed by the (contactId, contactDbId) pair. The pair is NOT assumed unique per file by contract;
//     it is only merged when the rows prove it:
//   * repeated pair, every field except the document-group fields equal, different group memberships
//       -> ONE file that carries all its group memberships (`groups`, kept, never dropped);
//   * repeated pair, any other field differs (file name, createdAt, billing period, an unknown field, ...)
//       -> `conflicting_duplicate`: two distinct files may share the pair, so the list cannot be trusted;
//   * repeated pair, rows identical INCLUDING the group (the same row twice, which a group membership does not
//     explain) -> `duplicate_records`.
// Either failure fails the whole read; nothing is silently dropped. Folding rows never hides a new upload from the
// before/after diff in a way that could confirm or release anything: see the note at `EmployeeDocumentListing`.
// A failed read never returns partial data. Callers treat it as "unknown": before an upload that means no upload,
// after an uncertain upload that means reconciliation_required.

export const EMPLOYEE_DOCUMENT_PAGE_SIZE = 40;
/** 50 pages x 40 = 2000 documents; an employee beyond that cannot be proven complete here and fails closed. */
export const EMPLOYEE_DOCUMENT_MAX_PAGES = 50;

/** The row fields that describe group membership, not the file. Everything else is file-defining. */
const GROUP_FIELDS = ["documentGroupId", "documentGroupDbId", "documentGroupName"] as const;

export type DocumentIdentity = { contactId: number; contactDbId: number };

/** One document-group membership of a file, as listed (absent and null are the same: "no value"). */
export type DocumentGroupMembership = { id: unknown; dbId: unknown; name: unknown };

export type ListedFile = DocumentIdentity & {
  /** How many list rows this file occupied (one per group membership). */
  rows: number;
  /** Every group membership of the file, in a stable order. Never persisted; no export decision reads it. */
  groups: DocumentGroupMembership[];
};

/**
 * What a complete, validated read of the list means.
 *
 * Note for the before/after upload reconciliation (ambiguous-write.ts): it diffs the set of files by identity pair.
 * A new upload that shares a pair with an existing file would not appear as "new"; that outcome is zero new files,
 * which ends at reconciliation_required (never success, never an automatic second upload), exactly as before folding.
 * A success needs exactly one NEW pair whose content matches the SHA-256 that was sent.
 */
export type EmployeeDocumentListing = {
  /** One identity per file, in order of first appearance. */
  identities: DocumentIdentity[];
  files: ListedFile[];
  /** Rows as the endpoint listed them (equals totalRecords). */
  rowCount: number;
  /** Rows without a usable contactId/contactDbId: counted, never matchable, invisible to a hash comparison. */
  uncomparableRowCount: number;
};

export type EmployeeDocumentListResult =
  | { ok: true; data: DocumentIdentity[] }
  | { ok: false; failure: ZvooveFailureFields };

export type EmployeeDocumentListingResult =
  | { ok: true; listing: EmployeeDocumentListing }
  | { ok: false; failure: ZvooveFailureFields };

function toIdentity(entry: EmployeeDocumentEntry): DocumentIdentity | null {
  if (entry.contactId === null || entry.contactId === undefined || entry.contactDbId === null || entry.contactDbId === undefined) {
    return null;
  }
  return { contactId: entry.contactId, contactDbId: entry.contactDbId };
}

function incomplete(issue: ListIssue, page: number, totalPages?: number): EmployeeDocumentListingResult {
  const failure: ZvooveFailureFields = { errorCode: "invalid_response", listIssue: issue, listPage: page };
  if (totalPages !== undefined) failure.listTotalPages = totalPages;
  return { ok: false, failure };
}

/** Deterministic, key-order-independent serialisation of any JSON value (used only to compare rows). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(obj[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Every field except the group fields, strictly (an absent field is NOT equal to a null one here). */
function fileDefiningFingerprint(entry: EmployeeDocumentEntry): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (!(GROUP_FIELDS as readonly string[]).includes(key)) rest[key] = value;
  }
  return canonical(rest);
}

function groupMembership(entry: EmployeeDocumentEntry): DocumentGroupMembership {
  const row = entry as Record<string, unknown>;
  return { id: row.documentGroupId ?? null, dbId: row.documentGroupDbId ?? null, name: row.documentGroupName ?? null };
}

type RawRow = { entry: EmployeeDocumentEntry; page: number };

export async function readEmployeeDocumentListing(employeeResourceId: string): Promise<EmployeeDocumentListingResult> {
  const base = `/temp-staffing-de/v5/employees/${encodeURIComponent(employeeResourceId)}/documents`;
  const rows: RawRow[] = [];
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

    // Exactly as many rows as this position implies: a full page, or the remainder on the last one.
    const expectedOnPage = Math.min(EMPLOYEE_DOCUMENT_PAGE_SIZE, Math.max(0, totalRecords - page * EMPLOYEE_DOCUMENT_PAGE_SIZE));
    if (data.length !== expectedOnPage) return incomplete("count_mismatch", page, totalPages);
    for (const entry of data) rows.push({ entry, page });
  }

  if (rows.length !== totalRecords) return incomplete("count_mismatch", totalPages - 1, totalPages);

  // Paging proven complete on raw rows. Now fold rows into files.
  type Bucket = { identity: DocumentIdentity; rows: RawRow[] };
  const buckets = new Map<string, Bucket>();
  let uncomparableRowCount = 0;
  for (const row of rows) {
    const identity = toIdentity(row.entry);
    if (identity === null) {
      uncomparableRowCount += 1; // not comparable; counted above, never matched
      continue;
    }
    const key = `${identity.contactId}#${identity.contactDbId}`;
    const bucket = buckets.get(key);
    if (bucket) bucket.rows.push(row);
    else buckets.set(key, { identity, rows: [row] });
  }

  const files: ListedFile[] = [];
  for (const { identity, rows: bucketRows } of buckets.values()) {
    const memberships = bucketRows.map((row) => canonical(groupMembership(row.entry)));
    if (bucketRows.length > 1) {
      const laterPage = bucketRows[bucketRows.length - 1].page;
      // Same pair, different file-defining content: two files may share the pair.
      const fingerprints = new Set(bucketRows.map((row) => fileDefiningFingerprint(row.entry)));
      if (fingerprints.size > 1) return incomplete("conflicting_duplicate", laterPage, totalPages);
      // Same file, but a row repeated with the same group: not explained by group membership.
      if (new Set(memberships).size !== memberships.length) return incomplete("duplicate_records", laterPage, totalPages);
    }
    const groups = bucketRows
      .map((row) => groupMembership(row.entry))
      .sort((a, b) => canonical(a).localeCompare(canonical(b)));
    files.push({ ...identity, rows: bucketRows.length, groups });
  }

  return {
    ok: true,
    listing: {
      identities: files.map(({ contactId, contactDbId }) => ({ contactId, contactDbId })),
      files,
      rowCount: rows.length,
      uncomparableRowCount,
    },
  };
}

/** Unique file identities of the complete list, or the failure. Never partial data. */
export async function readAllEmployeeDocuments(employeeResourceId: string): Promise<EmployeeDocumentListResult> {
  const result = await readEmployeeDocumentListing(employeeResourceId);
  return result.ok ? { ok: true, data: result.listing.identities } : result;
}
