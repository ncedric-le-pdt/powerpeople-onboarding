import { createHash } from "node:crypto";
import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { exportDocumentToEmployee } from "@/lib/zvoove/outbound/employee-document-adapter";
import { zvooveGet, zvooveGetBinary, zvoovePostMultipart } from "@/lib/zvoove/http-client";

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

// A complete single-page answer: the real API always carries pagination metadata, and a list without it is
// rejected as unproven (see employee-document-list.ts).
function documentsResponse(entries: { contactId: number; contactDbId: number }[]) {
  return {
    success: true as const,
    data: {
      metadata: { pageNumber: 0, pageSize: 40, totalPages: entries.length === 0 ? 0 : 1, totalRecords: entries.length },
      data: entries,
    },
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

    expect(result).toEqual({ outcome: "failed", failureStage: "file_listing" });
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

describe("exportDocumentToEmployee — paginated document list (live: PageNumber is zero-based, default page 40)", () => {
  type Doc = { contactId: number; contactDbId: number };
  const docs = (from: number, count: number): Doc[] => Array.from({ length: count }, (_, i) => ({ contactId: from + i, contactDbId: 2 }));

  // The list as the API serves it right now; `state.list` is swapped between the before and after reads.
  function serve(state: { list: Doc[]; failPage?: number }) {
    mockGet.mockImplementation(async (path: string) => {
      const query = new URL(`https://x${path}`).searchParams;
      const page = Number(query.get("PageNumber") ?? 0);
      if (state.failPage === page) return { success: false as const, error: { code: "timeout" as const } };
      return {
        success: true as const,
        data: {
          metadata: { pageNumber: page, pageSize: 40, totalPages: Math.ceil(state.list.length / 40), totalRecords: state.list.length },
          data: state.list.slice(page * 40, page * 40 + 40),
        },
      };
    });
  }

  test("the 'before' list of an employee with 47 documents is read completely (both pages) before the upload", async () => {
    serve({ list: docs(100, 47) });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 11, contactDbId: 2 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "success", zvooveContactId: 11, zvooveContactDbId: 2 });
    expect(mockGet.mock.calls.map((call) => call[0])).toEqual([
      `/temp-staffing-de/v5/employees/${EMPLOYEE_ID}/documents?PageNumber=0&PageSize=40`,
      `/temp-staffing-de/v5/employees/${EMPLOYEE_ID}/documents?PageNumber=1&PageSize=40`,
    ]);
  });

  test("an incomplete 'before' list (page 1 fails) authorizes NO upload", async () => {
    serve({ list: docs(100, 47), failPage: 1 });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "failed", failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("an inconsistent 'before' list (no pagination metadata) authorizes NO upload", async () => {
    mockGet.mockResolvedValue({ success: true, data: { data: docs(100, 3) } });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "failed", failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("ambiguous upload: the new file lands on page 1 of a 48-document list and is found and verified", async () => {
    const state = { list: docs(100, 47) as Doc[] };
    serve(state);
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, { contactId: 999, contactDbId: 2 }];
      return { success: false as const, error: { code: "timeout" as const } };
    });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE_BYTES });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "success", zvooveContactId: 999, zvooveContactDbId: 2 });
  });

  test("ambiguous upload: an incomplete re-list (page 1 fails afterwards) is reconciliation_required, never success or failed", async () => {
    const state: { list: Doc[]; failPage?: number } = { list: docs(100, 47) };
    serve(state);
    mockPostMultipart.mockImplementation(async () => {
      state.list = [...state.list, { contactId: 999, contactDbId: 2 }];
      state.failPage = 1;
      return { success: false as const, error: { code: "network_error" as const } };
    });

    const result = await exportDocumentToEmployee(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "network_error", errorHttpStatus: undefined, failureStage: "file_upload" });
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test("the upload request contract is unchanged: multipart to /v1/employees/{id}/files, field 'File', no extra fields", async () => {
    serve({ list: [] });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 11, contactDbId: 2 } });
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
});
