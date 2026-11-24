import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGet: vi.fn() }));

import { zvooveGet } from "@/lib/zvoove/http-client";
import {
  EMPLOYEE_DOCUMENT_MAX_PAGES,
  EMPLOYEE_DOCUMENT_PAGE_SIZE,
  readAllEmployeeDocuments,
  readEmployeeDocumentListing,
} from "@/lib/zvoove/outbound/employee-document-list";

const mockGet = vi.mocked(zvooveGet);
const EMPLOYEE = "100006887";
const SIZE = EMPLOYEE_DOCUMENT_PAGE_SIZE;

type Rec = { contactId: number | null; contactDbId: number | null; [field: string]: unknown };
const rec = (n: number): Rec => ({ contactId: n, contactDbId: 0 });
const records = (count: number): Rec[] => Array.from({ length: count }, (_, i) => rec(i + 1));

type Meta = { pageNumber: number; pageSize: number; totalPages: number; totalRecords: number };
const ok = (metadata: Meta, data: Rec[]) => ({ success: true as const, data: { metadata, data } });

/** A faithful fake of the endpoint: zero-based pages of 40 over `all`, honouring the requested PageNumber/PageSize. */
type Tweak = { meta?: Partial<Meta>; data?: Rec[] } | "fail" | "garbage" | undefined;
function serve(all: Rec[], tweak?: (page: number, meta: Meta, data: Rec[]) => Tweak) {
  mockGet.mockImplementation(async (path: string) => {
    const q = new URL(`http://x${path}`).searchParams;
    const page = Number(q.get("PageNumber") ?? 0);
    const size = Number(q.get("PageSize") ?? 40);
    const totalPages = Math.ceil(all.length / size);
    let meta: Meta = { pageNumber: page, pageSize: size, totalPages, totalRecords: all.length };
    let data = all.slice(page * size, page * size + size);
    const changed = tweak?.(page, meta, data);
    if (changed === "fail") return { success: false as const, error: { code: "timeout" as const } };
    if (changed === "garbage") return { success: true as const, data: { nope: true } };
    if (changed) {
      meta = { ...meta, ...changed.meta };
      data = changed.data ?? data;
    }
    return ok(meta, data);
  });
}

const requestedPages = () => mockGet.mock.calls.map((c) => Number(new URL(`http://x${c[0]}`).searchParams.get("PageNumber")));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("readAllEmployeeDocuments: complete, zero-based paging", () => {
  test.each([
    [0, 1],
    [1, 1],
    [39, 1],
    [40, 1],
    [41, 2],
    [47, 2],
    [79, 2],
    [80, 2],
    [81, 3],
    [200, 5],
  ])("%i records are read completely in %i request(s), starting at PageNumber=0", async (count, pages) => {
    serve(records(count));
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result).toEqual({ ok: true, data: records(count).map((r) => ({ contactId: r.contactId, contactDbId: r.contactDbId })) });
    expect(requestedPages()).toEqual(Array.from({ length: pages }, (_, i) => i));
  });

  test("every request names the zero-based page and the documented page size, for the right employee", async () => {
    serve(records(47));
    await readAllEmployeeDocuments(EMPLOYEE);
    expect(mockGet.mock.calls.map((c) => c[0])).toEqual([
      `/temp-staffing-de/v5/employees/${EMPLOYEE}/documents?PageNumber=0&PageSize=${SIZE}`,
      `/temp-staffing-de/v5/employees/${EMPLOYEE}/documents?PageNumber=1&PageSize=${SIZE}`,
    ]);
  });

  test("the production shape (47 records, totalPages 2) returns all 47, including the 7 on the second page", async () => {
    serve(records(47));
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result.ok && result.data).toHaveLength(47);
    expect(result.ok && result.data[46]).toEqual({ contactId: 47, contactDbId: 0 });
  });

  test("an empty list may announce zero pages or one", async () => {
    mockGet.mockResolvedValueOnce(ok({ pageNumber: 0, pageSize: SIZE, totalPages: 0, totalRecords: 0 }, []));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual({ ok: true, data: [] });
    mockGet.mockResolvedValueOnce(ok({ pageNumber: 0, pageSize: SIZE, totalPages: 1, totalRecords: 0 }, []));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual({ ok: true, data: [] });
  });

  test("a null data array (nullable in the contract) is an empty page only where the metadata promises nothing", async () => {
    // A new employee without documents: null data, zero records, zero or one announced page.
    mockGet.mockResolvedValueOnce({ success: true as const, data: { metadata: { pageNumber: 0, pageSize: SIZE, totalPages: 0, totalRecords: 0 }, data: null } });
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual({ ok: true, data: [] });
    mockGet.mockResolvedValueOnce({ success: true as const, data: { metadata: { pageNumber: 0, pageSize: SIZE, totalPages: 1, totalRecords: 0 }, data: null } });
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual({ ok: true, data: [] });
    // Null data where the metadata promises records is a missing page, never an empty list.
    mockGet.mockResolvedValueOnce({ success: true as const, data: { metadata: { pageNumber: 0, pageSize: SIZE, totalPages: 1, totalRecords: 3 }, data: null } });
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual({ ok: false, failure: expect.objectContaining({ listIssue: "count_mismatch", listPage: 0 }) });
  });

  test("records without a contact identity are counted but never matched", async () => {
    const all: Rec[] = [rec(1), { contactId: null, contactDbId: null }, rec(2)];
    serve(all);
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result).toEqual({ ok: true, data: [{ contactId: 1, contactDbId: 0 }, { contactId: 2, contactDbId: 0 }] });
  });

  test("the cap is exactly EMPLOYEE_DOCUMENT_MAX_PAGES pages", async () => {
    serve(records(EMPLOYEE_DOCUMENT_MAX_PAGES * SIZE));
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result.ok && result.data).toHaveLength(EMPLOYEE_DOCUMENT_MAX_PAGES * SIZE);
    expect(mockGet).toHaveBeenCalledTimes(EMPLOYEE_DOCUMENT_MAX_PAGES);
  });
});

describe("readAllEmployeeDocuments: fails closed, never partial", () => {
  const failed = (issue: string, page?: number) => ({
    ok: false,
    failure: expect.objectContaining({ errorCode: "invalid_response", listIssue: issue, ...(page === undefined ? {} : { listPage: page }) }),
  });

  test("more pages than the cap fail after the first page, without reading any further", async () => {
    serve(records((EMPLOYEE_DOCUMENT_MAX_PAGES + 1) * SIZE));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("too_many_pages", 0));
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("a page that fails mid-pagination fails the whole read and stops (the transport cause is kept)", async () => {
    serve(records(100), (page) => (page === 1 ? "fail" : undefined));
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result).toEqual({ ok: false, failure: expect.objectContaining({ errorCode: "timeout", listIssue: "page_failed", listPage: 1, listTotalPages: 3 }) });
    expect(requestedPages()).toEqual([0, 1]);
  });

  test("the first page failing is a failure with no data", async () => {
    serve(records(5), () => "fail");
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual({ ok: false, failure: expect.objectContaining({ listIssue: "page_failed", listPage: 0 }) });
  });

  test("a response that does not parse (first or later page) fails", async () => {
    serve(records(100), (page) => (page === 0 ? "garbage" : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("invalid_page", 0));
    serve(records(100), (page) => (page === 2 ? "garbage" : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("invalid_page", 2));
  });

  test("a response without pagination metadata fails (it cannot be proven complete)", async () => {
    mockGet.mockResolvedValueOnce({ success: true as const, data: { data: [rec(1)] } });
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("invalid_page", 0));
  });

  test("a page that echoes another page number or size fails", async () => {
    serve(records(100), (page) => (page === 1 ? { meta: { pageNumber: 2 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 1));
    serve(records(100), (page) => (page === 0 ? { meta: { pageSize: 50 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 0));
    // The old one-based request would have asked for page 1 first and been answered with the second page.
    serve(records(100), (page) => (page === 0 ? { meta: { pageNumber: 1 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 0));
  });

  test("totalPages that does not follow from totalRecords fails", async () => {
    serve(records(47), (page) => (page === 0 ? { meta: { totalPages: 1 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 0));
    serve(records(47), (page) => (page === 0 ? { meta: { totalPages: 3 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 0));
    mockGet.mockResolvedValueOnce(ok({ pageNumber: 0, pageSize: SIZE, totalPages: 4, totalRecords: 0 }, []));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 0));
  });

  test("totals that change between pages (the list moved while it was read) fail", async () => {
    serve(records(100), (page) => (page === 1 ? { meta: { totalRecords: 101 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 1));
    serve(records(100), (page) => (page === 2 ? { meta: { totalPages: 4 } } : undefined));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 2));
  });

  test("a page holding fewer or more records than its position implies fails (including the announced 47 vs 40 case)", async () => {
    serve(records(47), (page) => (page === 0 ? { data: records(39) } : undefined)); // short first page
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("count_mismatch", 0));
    serve(records(47), (page) => (page === 1 ? { data: records(47).slice(40, 46) } : undefined)); // 6 of 7
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("count_mismatch", 1));
    serve(records(47), (page) => (page === 1 ? { data: records(8).map((r) => ({ ...r, contactId: r.contactId! + 100 })) } : undefined)); // 8 instead of 7
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("count_mismatch", 1));
    // The Phase-1 production symptom: metadata promises 47 records but data is empty.
    mockGet.mockResolvedValueOnce(ok({ pageNumber: 0, pageSize: SIZE, totalPages: 2, totalRecords: 47 }, []));
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("count_mismatch", 0));
  });

  test("the same record twice, within a page or across pages, fails", async () => {
    const dup = records(47);
    dup[45] = dup[3]; // a record of page 0 repeated on page 1
    serve(dup);
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("duplicate_records", 1));
    const same = records(10);
    same[9] = same[0];
    serve(same);
    expect(await readAllEmployeeDocuments(EMPLOYEE)).toEqual(failed("duplicate_records", 0));
  });

  test("a failure never returns any of the records it did read", async () => {
    serve(records(100), (page) => (page === 2 ? "fail" : undefined));
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result.ok).toBe(false);
    expect("data" in result).toBe(false);
  });
});

// --------------------------------------------------------------------------------------------------------------
// Rows vs files. The live list returns one row per file AND document group (observed on a converted employee:
// totalRecords 9, 9 rows, 8 distinct files; the two rows of the repeated pair differed only in documentGroupId and
// documentGroupName). Paging is validated on raw rows; only afterwards are rows folded into files.
// --------------------------------------------------------------------------------------------------------------
describe("readEmployeeDocumentListing: document-group rows", () => {
  const TENANT_DB = 1201125561;
  /** A row shaped like the live response; `n` identifies the file, `group` the group membership. */
  const row = (n: number, group: { id: number | null; name: string | null } = { id: null, name: null }, over: Record<string, unknown> = {}): Rec => ({
    contactId: 1_900_000 + n,
    contactDbId: TENANT_DB,
    fileName: `file-${n}.pdf`,
    employeeId: Number(EMPLOYEE),
    createdAt: "2026-11-01T08:00:00Z",
    billingMonth: null,
    billingYear: null,
    documentGroupId: group.id,
    documentGroupDbId: group.id === null ? null : TENANT_DB,
    documentGroupName: group.name,
    ...over,
  });
  const failed = (issue: string, page: number) => ({
    ok: false,
    failure: expect.objectContaining({ errorCode: "invalid_response", listIssue: issue, listPage: page }),
  });
  const GROUP_A = { id: 11, name: "Group A" };
  const GROUP_B = { id: 12, name: "Group B" };

  /** Milli's observed shape: nine rows, eight distinct files; rows 0 and 1 are the same file in two groups. */
  const NINE_ROWS: Rec[] = [row(1, GROUP_A), row(1, GROUP_B), row(2), row(3), row(4), row(5), row(6), row(7), row(8)];

  test("the observed nine-row / eight-pair response is read as eight files; the repeated file keeps both groups", async () => {
    serve(NINE_ROWS);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.listing.rowCount).toBe(9);
    expect(result.listing.files).toHaveLength(8);
    expect(result.listing.identities).toHaveLength(8);
    expect(result.listing.uncomparableRowCount).toBe(0);
    expect(result.listing.files[0]).toMatchObject({ contactId: 1_900_001, contactDbId: TENANT_DB, rows: 2 });
    expect(result.listing.files[0].groups).toEqual([
      { id: 11, dbId: TENANT_DB, name: "Group A" },
      { id: 12, dbId: TENANT_DB, name: "Group B" },
    ]);
    expect(result.listing.files.slice(1).every((f) => f.rows === 1)).toBe(true);
    expect(requestedPages()).toEqual([0]);
  });

  test("the thin wrapper returns the same eight unique identities, in order of first appearance", async () => {
    serve(NINE_ROWS);
    const result = await readAllEmployeeDocuments(EMPLOYEE);
    expect(result).toEqual({ ok: true, data: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ contactId: 1_900_000 + n, contactDbId: TENANT_DB })) });
  });

  test("a file with a group row and a no-group row keeps both memberships", async () => {
    serve([row(1, GROUP_A), row(1), row(2)]);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result.ok && result.listing.files[0]).toMatchObject({ rows: 2 });
    expect(result.ok && result.listing.files[0].groups).toHaveLength(2);
  });

  test("a file in three groups is one file with three memberships", async () => {
    serve([row(1, GROUP_A), row(1, GROUP_B), row(1, { id: 13, name: "Group C" })]);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result.ok && result.listing.files).toHaveLength(1);
    expect(result.ok && result.listing.files[0]).toMatchObject({ rows: 3 });
  });

  test("an absent group field and a null one are the same 'no group' (a no-group row differing only that way is still a duplicate)", async () => {
    const withoutGroupFields = (r: Rec): Rec => {
      const copy: Rec = { ...r };
      delete copy.documentGroupId;
      delete copy.documentGroupDbId;
      delete copy.documentGroupName;
      return copy;
    };
    serve([row(1, GROUP_A), withoutGroupFields(row(1))]); // absent == null: one group + one "no group": merged
    const merged = await readEmployeeDocumentListing(EMPLOYEE);
    expect(merged.ok && merged.listing.files).toHaveLength(1);

    serve([withoutGroupFields(row(1)), row(1)]); // both "no group": the same row twice
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("duplicate_records", 0));
  });

  test("rows of one file on both sides of a page boundary are merged across pages", async () => {
    const all = [...Array.from({ length: 39 }, (_, i) => row(i + 1)), row(100, GROUP_A), row(100, GROUP_B)]; // rows 39 and 40 (page 0 | page 1)
    serve(all);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result.ok && result.listing.rowCount).toBe(41);
    expect(result.ok && result.listing.files).toHaveLength(40);
    expect(requestedPages()).toEqual([0, 1]);
  });

  test.each([
    ["the file name", { fileName: "other.pdf" }],
    ["createdAt", { createdAt: "2026-11-02T08:00:00Z" }],
    ["the billing period", { billingMonth: 3, billingYear: 2026 }],
    ["a field the code does not model", { somethingNew: "x" }],
    ["a non-group field being null on one row and absent on the other", { billingMonth: undefined }],
  ])("a repeated pair that differs in %s is a conflicting duplicate, never merged", async (_name, over) => {
    const second = row(1, GROUP_B, over);
    if ("billingMonth" in over && over.billingMonth === undefined) delete (second as Record<string, unknown>).billingMonth;
    serve([row(1, GROUP_A), second, row(2)]);
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("conflicting_duplicate", 0));
  });

  test("a conflicting duplicate across pages is reported on the later page and returns no files", async () => {
    const all = [...Array.from({ length: 40 }, (_, i) => row(i + 1)), row(5, GROUP_B, { fileName: "other.pdf" })];
    serve(all);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result).toEqual(failed("conflicting_duplicate", 1));
    expect("listing" in result).toBe(false);
  });

  test("the same row twice (same group) is a duplicate, even though a repeated pair with another group is not", async () => {
    serve([row(1, GROUP_A), row(1, GROUP_A)]);
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("duplicate_records", 0));
    serve([row(1, GROUP_A), row(1, GROUP_B), row(1, GROUP_A)]);
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("duplicate_records", 0));
  });

  test("raw-row paging validation is unchanged: totalRecords counts ROWS, so 9 rows announcing 8 records fail", async () => {
    serve(NINE_ROWS, (page) => (page === 0 ? { meta: { totalRecords: 8 } } : undefined));
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("count_mismatch", 0));
    serve(NINE_ROWS, (page) => (page === 0 ? { data: NINE_ROWS.slice(0, 8) } : undefined)); // a short page, even though 8 files would be right
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("count_mismatch", 0));
  });

  test("multi-page metadata checks still run on raw rows before any folding", async () => {
    const all = [...Array.from({ length: 40 }, (_, i) => row(i + 1)), row(1, GROUP_B), row(2, GROUP_B)];
    serve(all, (page) => (page === 1 ? { meta: { totalRecords: 43 } } : undefined));
    expect(await readEmployeeDocumentListing(EMPLOYEE)).toEqual(failed("metadata_inconsistent", 1));
  });

  test("rows without a usable identity are counted as uncomparable and never matched", async () => {
    serve([row(1), { ...row(2), contactId: null }, { ...row(3), contactDbId: null }]);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result.ok && result.listing.uncomparableRowCount).toBe(2);
    expect(result.ok && result.listing.files).toHaveLength(1);
    expect(result.ok && result.listing.rowCount).toBe(3);
  });

  test("the pair is the only identity used: files sharing a contactId but not the pair are separate files", async () => {
    serve([row(1), { ...row(2), contactId: 1_900_001, contactDbId: TENANT_DB + 1 }]);
    const result = await readEmployeeDocumentListing(EMPLOYEE);
    expect(result.ok && result.listing.files).toHaveLength(2);
  });
});
