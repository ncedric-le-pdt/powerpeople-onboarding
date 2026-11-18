import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/zvoove/http-client", () => ({ zvooveGet: vi.fn() }));

import { readAllEmployeeDocuments, EMPLOYEE_DOCUMENTS_MAX_PAGES } from "@/lib/zvoove/outbound/employee-document-list";
import { zvooveGet } from "@/lib/zvoove/http-client";

const mockGet = vi.mocked(zvooveGet);
const ID = "400000009";

type Doc = { contactId: number | null; contactDbId: number | null };
const docs = (from: number, count: number): Doc[] => Array.from({ length: count }, (_, i) => ({ contactId: from + i, contactDbId: 7 }));

/** A faithful fake of the live API: zero-based PageNumber, PageSize echoed, page slice of `all`. */
function serveList(all: Doc[], opts: { maxPageSize?: number } = {}) {
  mockGet.mockImplementation(async (path: string) => {
    const query = new URL(`https://x${path}`).searchParams;
    const requested = Number(query.get("PageSize") ?? 40);
    const size = Math.min(requested, opts.maxPageSize ?? requested);
    const page = Number(query.get("PageNumber") ?? 0);
    return {
      success: true as const,
      data: {
        metadata: { pageNumber: page, pageSize: size, totalPages: all.length === 0 ? 0 : Math.ceil(all.length / size), totalRecords: all.length },
        data: all.slice(page * size, page * size + size),
      },
    };
  });
}

beforeEach(() => vi.clearAllMocks());

describe("readAllEmployeeDocuments — complete, verified reads", () => {
  test.each([0, 1, 39, 40, 41, 47, 80, 81, 400])("%i documents are all returned, from PageNumber=0, one request per page", async (count) => {
    serveList(docs(1, count));
    const result = await readAllEmployeeDocuments(ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.identities).toHaveLength(count);
    expect(result.totalRecords).toBe(count);
    const paths = mockGet.mock.calls.map((call) => call[0]);
    expect(paths[0]).toBe(`/temp-staffing-de/v5/employees/${ID}/documents?PageNumber=0&PageSize=40`);
    expect(paths).toHaveLength(Math.max(1, Math.ceil(count / 40)));
    paths.forEach((path, index) => expect(path).toContain(`PageNumber=${index}&`));
  });

  test("47 documents: page 1 holds the last seven (the records an un-paged read missed)", async () => {
    serveList(docs(1, 47));
    const result = await readAllEmployeeDocuments(ID);
    expect(result.ok && result.identities.map((i) => i.contactId)).toEqual(Array.from({ length: 47 }, (_, i) => i + 1));
  });

  test("a server that clamps the page size is honoured: later pages use the echoed size", async () => {
    serveList(docs(1, 47), { maxPageSize: 10 });
    const result = await readAllEmployeeDocuments(ID);
    expect(result.ok && result.identities).toHaveLength(47);
    expect(mockGet.mock.calls.map((call) => call[0])[1]).toContain("PageNumber=1&PageSize=10");
  });

  test("records without a file identity are counted but never returned as a file", async () => {
    serveList([...docs(1, 3), { contactId: null, contactDbId: null }]);
    const result = await readAllEmployeeDocuments(ID);
    expect(result).toMatchObject({ ok: true, totalRecords: 4 });
    expect(result.ok && result.identities).toHaveLength(3);
  });

  test("a null data array is an empty page only when the total is zero", async () => {
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 0, totalRecords: 0 }, data: null } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: true, totalRecords: 0 });
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 3 }, data: null } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });
});

describe("readAllEmployeeDocuments — fail closed", () => {
  test("an API failure on the first page is a failure with its code", async () => {
    mockGet.mockResolvedValue({ success: false, error: { code: "server_error", status: 503 } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false, failure: { errorCode: "server_error", httpStatus: 503 } });
  });

  test("an API failure midway returns no partial list", async () => {
    const all = docs(1, 100);
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get("PageNumber"));
      if (page === 1) return { success: false as const, error: { code: "timeout" as const } };
      return { success: true as const, data: { metadata: { pageNumber: page, pageSize: 40, totalPages: 3, totalRecords: 100 }, data: all.slice(page * 40, page * 40 + 40) } };
    });
    const result = await readAllEmployeeDocuments(ID);
    expect(result).toMatchObject({ ok: false, failure: { errorCode: "timeout" } });
    expect(result).not.toHaveProperty("identities");
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  test("a failure on the last page is also a failure", async () => {
    const all = docs(1, 47);
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get("PageNumber"));
      if (page === 1) return { success: false as const, error: { code: "rate_limited" as const, status: 429 } };
      return { success: true as const, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 2, totalRecords: 47 }, data: all.slice(0, 40) } };
    });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false, failure: { errorCode: "rate_limited" } });
  });

  test("a response without pagination metadata is never read as a complete list", async () => {
    mockGet.mockResolvedValue({ success: true, data: { data: docs(1, 3) } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false, failure: { errorCode: "invalid_response" } });
  });

  test("the legacy mismatch itself: metadata says 47 but the page holds nothing -> rejected", async () => {
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 2, totalRecords: 47 }, data: [] } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("an echoed PageNumber that differs from the request is rejected", async () => {
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 1, pageSize: 40, totalPages: 1, totalRecords: 3 }, data: docs(1, 3) } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("totals that disagree with the page size are rejected", async () => {
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 1, totalRecords: 47 }, data: docs(1, 40) } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("a page size larger than requested is rejected", async () => {
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 0, pageSize: 100, totalPages: 1, totalRecords: 3 }, data: docs(1, 3) } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("a list that grows between pages (totals change) is rejected", async () => {
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get("PageNumber"));
      const total = page === 0 ? 47 : 48;
      const all = docs(1, total);
      return { success: true as const, data: { metadata: { pageNumber: page, pageSize: 40, totalPages: 2, totalRecords: total }, data: all.slice(page * 40, page * 40 + 40) } };
    });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("a record that crossed a page boundary (duplicate identity) is rejected, not deduplicated", async () => {
    const all = docs(1, 47);
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get("PageNumber"));
      // a document was inserted at the front after page 0 was read: page 1 repeats the old record 40
      const slice = page === 0 ? all.slice(0, 40) : [all[39], ...all.slice(40, 46)].concat([all[46]]);
      return { success: true as const, data: { metadata: { pageNumber: page, pageSize: 40, totalPages: 2, totalRecords: 47 }, data: slice } };
    });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("a page holding fewer records than the metadata promises (a missing record) is rejected", async () => {
    const all = docs(1, 47);
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`https://x${path}`).searchParams.get("PageNumber"));
      return { success: true as const, data: { metadata: { pageNumber: page, pageSize: 40, totalPages: 2, totalRecords: 47 }, data: page === 0 ? all.slice(0, 40) : all.slice(40, 46) } };
    });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
  });

  test("more pages than the safety cap are refused without reading them all", async () => {
    const total = (EMPLOYEE_DOCUMENTS_MAX_PAGES + 1) * 40;
    mockGet.mockResolvedValue({ success: true, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: EMPLOYEE_DOCUMENTS_MAX_PAGES + 1, totalRecords: total }, data: docs(1, 40) } });
    expect(await readAllEmployeeDocuments(ID)).toMatchObject({ ok: false });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  test("only GET requests to the one documents path are made", async () => {
    serveList(docs(1, 85));
    await readAllEmployeeDocuments(ID);
    for (const [path] of mockGet.mock.calls) expect(path).toMatch(new RegExp(`^/temp-staffing-de/v5/employees/${ID}/documents\\?PageNumber=\\d+&PageSize=40$`));
  });
});
