import { createHash } from "node:crypto";
import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { exportDocumentToEmployee, listEmployeeDocuments } from "@/lib/zvoove/outbound/employee-document-adapter";
import { zvooveGet, zvooveGetBinary, zvoovePostMultipart } from "@/lib/zvoove/http-client";
import { verifyRemoteDocumentPresence } from "@/lib/zvoove/outbound/document-presence";

vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: vi.fn(),
  zvooveGetBinary: vi.fn(),
  zvoovePostMultipart: vi.fn(),
}));

const mockGet = vi.mocked(zvooveGet);
const mockGetBinary = vi.mocked(zvooveGetBinary);
const mockPostMultipart = vi.mocked(zvoovePostMultipart);

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

const EMPLOYEE_ID = "400000009";
const FILE_BYTES = Buffer.from("employee-doc");
const CHECKSUM = sha256Hex(FILE_BYTES);
const FILE = { employeeResourceId: EMPLOYEE_ID, fileBuffer: FILE_BYTES, filename: "id.pdf", mimeType: "application/pdf", expectedSha256: CHECKSUM };

// One complete page of the real paged shape (PageNumber is zero-based; up to 40 records per page).
function documentsResponse(entries: { contactId: number; contactDbId: number }[]) {
  return {
    success: true as const,
    data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: entries.length === 0 ? 0 : 1, totalRecords: entries.length }, data: entries },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("exportDocumentToEmployee — direct upload, no Kontakt concept", () => {
  test("a definitive successful upload, checksum-verified, is a success", async () => {
    mockGet.mockResolvedValueOnce(documentsResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 11, contactDbId: 2 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "success", zvooveContactId: 11, zvooveContactDbId: 2 });
  });

  test("a definitive upload whose downloaded content does not match the checksum -> reconciliation_required", async () => {
    mockGet.mockResolvedValueOnce(documentsResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 11, contactDbId: 2 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("wrong bytes") });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "invalid_response", failureStage: "file_readback", zvooveContactId: 11, zvooveContactDbId: 2 });
  });

  test("a definitive upload failure (e.g. 404) is a clean, safely-retryable failed", async () => {
    mockGet.mockResolvedValueOnce(documentsResponse([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "not_found", status: 404 } });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "failed", errorCode: "not_found", errorHttpStatus: 404, failureStage: "file_upload" });
  });

  test("Ticket T11 pre-commit review: a 500 during upload is NOT a clean failure — it reconciles via before/after diff like a timeout", async () => {
    mockGet.mockResolvedValueOnce(documentsResponse([])).mockResolvedValueOnce(documentsResponse([{ contactId: 11, contactDbId: 2 }]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "success", zvooveContactId: 11, zvooveContactDbId: 2 });
  });

  test("an ambiguous (timeout) upload reconciles via before/after diff against the employee document list", async () => {
    mockGet.mockResolvedValueOnce(documentsResponse([])).mockResolvedValueOnce(documentsResponse([{ contactId: 11, contactDbId: 2 }]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "success", zvooveContactId: 11, zvooveContactDbId: 2 });
  });

  test("a network_error with the employee document list itself unreadable afterwards -> reconciliation_required, never failed", async () => {
    mockGet.mockResolvedValueOnce(documentsResponse([])).mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "network_error" } });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error", errorHttpStatus: undefined, failureStage: "file_upload" });
  });

  test("the initial document-list read failing fails the whole export cleanly, before any upload is attempted", async () => {
    mockGet.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "failed", errorCode: "server_error", errorHttpStatus: 500, failureDetail: "page_failed", failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("Ticket T11.2 — an unresolved unexpected_status 409 upload persists reconciliation_required / unexpected_status / 409", async () => {
    vi.useFakeTimers();
    try {
      mockGet.mockResolvedValueOnce(documentsResponse([])).mockResolvedValue(documentsResponse([]));
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 409 } });

      const pending = exportDocumentToEmployee({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "unexpected_status", errorHttpStatus: 409, failureStage: "file_upload" });
    } finally {
      vi.useRealTimers();
    }
  });
});

// --------------------------------------------------------------------------------------------------------------
// Issue #151: the employee document list is PAGED (zero-based PageNumber, 40 per page). The reconciliation of an
// uncertain upload compares the list before and after, so an incomplete or inconsistent read must never lead to
// (another) upload or to a "success" it cannot prove.
// --------------------------------------------------------------------------------------------------------------
describe("exportDocumentToEmployee — paged employee list (issue #151)", () => {
  type Rec = { contactId: number; contactDbId: number };
  const many = (count: number, from = 1): Rec[] => Array.from({ length: count }, (_, i) => ({ contactId: from + i, contactDbId: 0 }));
  const NEW_FILE: Rec = { contactId: 9001, contactDbId: 0 };

  /** A fake of the paged endpoint over the CURRENT contents of `state.list`; `after` is what the list shows once an upload was attempted. */
  function servePages(state: { list: Rec[] }, tweak?: (call: number, page: number, meta: Record<string, number>, data: Rec[]) => { meta?: Record<string, number>; data?: Rec[] } | "fail" | undefined) {
    let call = 0;
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`http://x${path}`).searchParams.get("PageNumber") ?? 0);
      const all = state.list;
      let meta: Record<string, number> = { pageNumber: page, pageSize: 40, totalPages: Math.ceil(all.length / 40), totalRecords: all.length };
      let data = all.slice(page * 40, page * 40 + 40);
      const changed = tweak?.(call, page, meta, data);
      call += 1;
      if (changed === "fail") return { success: false as const, error: { code: "timeout" as const } };
      if (changed) {
        meta = { ...meta, ...changed.meta };
        data = changed.data ?? data;
      }
      return { success: true as const, data: { metadata: meta, data } };
    });
  }

  test("an employee with 47 documents (two pages): the upload goes out once and the readback confirms it", async () => {
    const state = { list: many(47) };
    servePages(state);
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, NEW_FILE];
      return { success: true, data: { contactId: 9001, contactDbId: 0 } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    expect(await exportDocumentToEmployee(FILE)).toEqual({ outcome: "success", zvooveContactId: 9001, zvooveContactDbId: 0 });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    // The before-list read BOTH pages, from the zero-based first one.
    const pages = mockGet.mock.calls.map((c) => new URL(`http://x${c[0]}`).searchParams.get("PageNumber"));
    expect(pages).toEqual(["0", "1"]);
  });

  test("a timed-out upload whose file landed on the SECOND page is found by the reconciliation (a first-page read would miss it)", async () => {
    const state = { list: many(47) }; // new file becomes record 48, i.e. the 8th on page 1
    servePages(state);
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, NEW_FILE];
      return { success: false, error: { code: "timeout" } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    expect(await exportDocumentToEmployee(FILE)).toEqual({ outcome: "success", zvooveContactId: 9001, zvooveContactDbId: 0 });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("the before-list failing on a later page fails the export BEFORE any upload (no blind upload on an incomplete list)", async () => {
    servePages({ list: many(47) }, (_call, page) => (page === 1 ? "fail" : undefined));
    const result = await exportDocumentToEmployee(FILE);
    expect(result).toMatchObject({ outcome: "failed", failureDetail: "page_failed", failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test.each([
    ["metadata that contradicts the data", (_c: number, page: number) => (page === 0 ? { meta: { totalRecords: 99, totalPages: 3 } } : undefined), "metadata_inconsistent"],
    ["a repeated record across pages", (_c: number, page: number) => (page === 1 ? { data: many(7, 5) } : undefined), "duplicate_records"],
    ["a short first page", (_c: number, page: number) => (page === 0 ? { data: many(39) } : undefined), "count_mismatch"],
    ["a wrong page echo", (_c: number, page: number) => (page === 1 ? { meta: { pageNumber: 0 } } : undefined), "metadata_inconsistent"],
  ])("an inconsistent before-list (%s) fails the export before any upload, recording the list issue", async (_name, tweak, detail) => {
    servePages({ list: many(47) }, tweak);
    expect(await exportDocumentToEmployee(FILE)).toEqual({ outcome: "failed", errorCode: "invalid_response", failureDetail: detail, failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("an uncertain upload whose re-list is incomplete ends reconciliation_required: never success, never a second upload", async () => {
    const state = { list: many(47) };
    servePages(state, (call, page) => (call >= 2 && page === 1 ? "fail" : undefined)); // before-list (2 calls) fine, every re-list loses page 1
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, NEW_FILE];
      return { success: false, error: { code: "network_error" } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);
    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error", errorHttpStatus: undefined, failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("a re-list that repeats a record from the first page on the second is not trusted: reconciliation_required", async () => {
    const state = { list: many(47) };
    // Eight records on page 1 as announced, but one of them is record 1 again: the pages do not describe one list.
    servePages(state, (call, page) => (call >= 2 && page === 1 ? { data: [...many(47).slice(40, 46), many(1)[0], NEW_FILE] } : undefined));
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, NEW_FILE];
      return { success: false, error: { code: "timeout" } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);
    expect(result.outcome).toBe("reconciliation_required");
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("a list that changes while it is being read (totals differ between pages) is not used for the comparison", async () => {
    const state = { list: many(47) };
    servePages(state, (call, page) => (call >= 2 && page === 1 ? { meta: { totalRecords: 49 } } : undefined));
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, NEW_FILE];
      return { success: false, error: { code: "timeout" } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });
    expect((await exportDocumentToEmployee(FILE)).outcome).toBe("reconciliation_required");
  });

  test("an exact-checksum mismatch on the page-2 file is still never a success (checksum verification preserved)", async () => {
    const state = { list: many(47) };
    servePages(state);
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, NEW_FILE];
      return { success: false, error: { code: "timeout" } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("different bytes") });
    expect((await exportDocumentToEmployee(FILE)).outcome).toBe("reconciliation_required");
  });

  test("listEmployeeDocuments returns every record, or null with the closed issue code for the failure sink", async () => {
    servePages({ list: many(47) });
    expect(await listEmployeeDocuments(EMPLOYEE_ID)).toHaveLength(47);

    servePages({ list: many(47) }, (_call, page) => (page === 1 ? { data: many(6, 41) } : undefined));
    const sink = vi.fn();
    expect(await listEmployeeDocuments(EMPLOYEE_ID, sink)).toBeNull();
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "invalid_response", listIssue: "count_mismatch", listPage: 1 }));
  });

  test("the presence check built on the list treats an incomplete read as unknown (never as 'nothing there'), reading no content", async () => {
    servePages({ list: many(20, 1).concat(many(5, 100)) }, (_call, page) => (page === 0 ? { meta: { totalRecords: 26 } } : undefined));
    const presence = await verifyRemoteDocumentPresence({
      listFiles: (onFailure) => listEmployeeDocuments(EMPLOYEE_ID, onFailure),
      expectedSha256: CHECKSUM,
      expectedBytes: FILE_BYTES.length,
    });
    expect(presence).toMatchObject({ outcome: "unknown", reason: "listing_failed" });
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("an employee with no documents at all (null data, zero records) is exported normally", async () => {
    mockGet.mockResolvedValueOnce({ success: true as const, data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: 0, totalRecords: 0 }, data: null } });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 11, contactDbId: 2 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });
    expect(await exportDocumentToEmployee(FILE)).toEqual({ outcome: "success", zvooveContactId: 11, zvooveContactDbId: 2 });
  });

  test("the upload request contract is unchanged: one multipart POST to /v1/employees/{id}/files, field 'File', no extra fields", async () => {
    servePages({ list: many(47) });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 9001, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });
    await exportDocumentToEmployee(FILE);
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(mockPostMultipart).toHaveBeenCalledWith(
      `/temp-staffing-de/v1/employees/${EMPLOYEE_ID}/files`,
      {},
      { buffer: FILE_BYTES, filename: "id.pdf", mimeType: "application/pdf" },
      "File",
    );
  });

  test("a record WITHOUT contact identifiers can never produce a false-positive reconciliation: it is not a candidate and is never downloaded", async () => {
    // After the uncertain upload the list shows one extra record, but it carries no contact identity.
    const state = { list: many(47) };
    let withAnonymous = false;
    mockGet.mockImplementation(async (path: string) => {
      const page = Number(new URL(`http://x${path}`).searchParams.get("PageNumber") ?? 0);
      const records: { contactId: number | null; contactDbId: number | null }[] = [...state.list];
      if (withAnonymous) records.push({ contactId: null, contactDbId: null });
      return {
        success: true as const,
        data: { metadata: { pageNumber: page, pageSize: 40, totalPages: Math.ceil(records.length / 40), totalRecords: records.length }, data: records.slice(page * 40, page * 40 + 40) },
      };
    });
    mockPostMultipart.mockImplementation(async () => {
      withAnonymous = true;
      return { success: false, error: { code: "timeout" } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);
    expect(result.outcome).toBe("reconciliation_required"); // unresolved, never "success"
    expect(mockGetBinary).not.toHaveBeenCalled(); // nothing to verify: it has no identity to download
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });
});

// --------------------------------------------------------------------------------------------------------------
// One row per file AND document group (observed on a converted employee: 9 rows, 8 files). Folding the rows into
// files must never hide a new upload in a way that confirms or releases anything.
// --------------------------------------------------------------------------------------------------------------
describe("exportDocumentToEmployee — document-group rows and the before/after reconciliation", () => {
  const TENANT_DB = 1201125561;
  type Row = Record<string, unknown>;
  const row = (n: number, group?: number): Row => ({
    contactId: 1_900_000 + n,
    contactDbId: TENANT_DB,
    fileName: `f${n}.pdf`,
    createdAt: "2026-11-01T08:00:00Z",
    documentGroupId: group ?? null,
    documentGroupName: group === undefined ? null : `group ${group}`,
  });
  const page = (rows: Row[]) => ({
    success: true as const,
    data: { metadata: { pageNumber: 0, pageSize: 40, totalPages: rows.length === 0 ? 0 : 1, totalRecords: rows.length }, data: rows },
  });
  /** Milli's observed shape: nine rows, eight files; rows 0 and 1 are the same file in two groups. */
  const NINE: Row[] = [row(1, 11), row(1, 12), row(2), row(3), row(4), row(5), row(6), row(7), row(8)];
  const NEW_ID = 1_900_099;

  test("the nine-row list is accepted as a before-list, and an upload that lands under two groups is confirmed once its content matches", async () => {
    mockGet.mockResolvedValueOnce(page(NINE)).mockResolvedValueOnce(page([...NINE, row(99, 11), row(99, 12)]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "success", zvooveContactId: NEW_ID, zvooveContactDbId: TENANT_DB });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    // Exactly one new file was downloaded and compared, never the two rows separately.
    expect(mockGetBinary).toHaveBeenCalledTimes(1);
  });

  test("a new file under two groups whose content does NOT match is never a success", async () => {
    mockGet.mockResolvedValueOnce(page(NINE)).mockResolvedValueOnce(page([...NINE, row(99, 11), row(99, 12)]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("someone else's file") });

    expect((await exportDocumentToEmployee(FILE)).outcome).toBe("reconciliation_required");
  });

  test("an upload that reuses an existing identity pair is not seen as new: reconciliation_required, never success, never a second upload", async () => {
    mockGet.mockResolvedValue(page(NINE)); // before and every re-list: the same eight files
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toMatchObject({ outcome: "reconciliation_required", failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("an existing file gaining a group row while the upload is uncertain adds no new file: reconciliation_required", async () => {
    mockGet.mockResolvedValueOnce(page(NINE)).mockResolvedValue(page([...NINE, row(2, 13)]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    expect((await exportDocumentToEmployee(FILE)).outcome).toBe("reconciliation_required");
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("a before-list with two different files sharing a pair fails before any upload and records the issue", async () => {
    mockGet.mockResolvedValueOnce(page([row(1, 11), { ...row(1, 12), fileName: "different.pdf" }, row(2)]));

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "failed", errorCode: "invalid_response", failureDetail: "conflicting_duplicate", failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("an uncertain upload whose re-list shows conflicting duplicates ends reconciliation_required", async () => {
    mockGet.mockResolvedValueOnce(page(NINE)).mockResolvedValue(page([...NINE, row(99, 11), { ...row(99, 12), fileName: "x.pdf" }]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    expect((await exportDocumentToEmployee(FILE)).outcome).toBe("reconciliation_required");
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("the unique-file identities are what the presence check compares: eight downloads for the nine-row list, none twice", async () => {
    mockGet.mockResolvedValue(page(NINE));
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("other") });

    const result = await verifyRemoteDocumentPresence({
      listFiles: (onFailure) => listEmployeeDocuments(EMPLOYEE_ID, onFailure),
      expectedSha256: CHECKSUM,
      expectedBytes: FILE_BYTES.length,
    });

    expect(result).toEqual({ outcome: "no_match", filesChecked: 8 });
    const downloaded = mockGetBinary.mock.calls.map((call) => call[0]);
    expect(new Set(downloaded).size).toBe(8);
    expect(downloaded).toHaveLength(8);
  });

  test("a byte-identical file listed under two groups is found", async () => {
    mockGet.mockResolvedValue(page(NINE));
    mockGetBinary.mockImplementation(async (path: string) => ({ success: true as const, data: path.includes(`/${1_900_001}/`) ? FILE_BYTES : Buffer.from("other") }));

    const result = await verifyRemoteDocumentPresence({
      listFiles: (onFailure) => listEmployeeDocuments(EMPLOYEE_ID, onFailure),
      expectedSha256: CHECKSUM,
      expectedBytes: FILE_BYTES.length,
    });

    expect(result).toMatchObject({ outcome: "found", file: { contactId: 1_900_001, contactDbId: TENANT_DB }, matchingFiles: 1 });
  });
});
