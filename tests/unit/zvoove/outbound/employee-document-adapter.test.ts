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

function documentsResponse(entries: { contactId: number; contactDbId: number }[]) {
  return { success: true as const, data: { data: entries } };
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
