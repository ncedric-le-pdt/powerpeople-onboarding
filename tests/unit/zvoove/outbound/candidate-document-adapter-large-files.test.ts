import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { ZVOOVE_EXPORT_MAX_BYTES } from "@/lib/zvoove/outbound/export-size-limit";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart } from "@/lib/zvoove/http-client";

vi.mock("@/lib/zvoove/http-client", () => ({
  zvooveGet: vi.fn(),
  zvooveGetBinary: vi.fn(),
  zvoovePostJson: vi.fn(),
  zvoovePostMultipart: vi.fn(),
}));

const mockGet = vi.mocked(zvooveGet);
const mockGetBinary = vi.mocked(zvooveGetBinary);
const mockPostJson = vi.mocked(zvoovePostJson);
const mockPostMultipart = vi.mocked(zvoovePostMultipart);

const sha256 = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
const contacts = (list: { id: number; contactTypeId: string }[]) => ({ success: true as const, data: list });
const files = (list: { contactId: number; contactDbId: number }[]) => ({ success: true as const, data: list });

// Synthetic documents only. LARGE is a document close to (just below) the
// zvoove export limit of 9,900,000 bytes.
const SMALL = Buffer.from("%PDF-1.4 synthetic small document");
const LARGE = Buffer.alloc(9_850_000, 0x41);
const fileFor = (buffer: Buffer) => ({
  candidateResourceId: "100007136",
  kontaktType: "AE" as const,
  fileBuffer: buffer,
  filename: "synthetic.pdf",
  mimeType: "application/pdf",
  expectedSha256: sha256(buffer),
});

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  process.env.ZVOOVE_CONTACT_OPERATOR_ID = "SYS";
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  vi.useRealTimers();
});

function existingKontaktNoFiles() {
  mockGet.mockResolvedValueOnce(contacts([{ id: 7, contactTypeId: "AE" }])).mockResolvedValueOnce(files([]));
}

describe("document upload — success paths", () => {
  test("a small PDF uploads, is read back and verified", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 1 } });
    mockGetBinary.mockResolvedValue({ success: true, data: SMALL });

    const result = await exportDocumentToCandidate(fileFor(SMALL));

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 1 });
  });

  test("a large PDF (9,850,000 bytes) is sent whole, and read back with a size-scaled timeout", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 2 } });
    mockGetBinary.mockResolvedValue({ success: true, data: LARGE });

    const result = await exportDocumentToCandidate(fileFor(LARGE));

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 2 });
    const uploaded = mockPostMultipart.mock.calls[0][2];
    expect(uploaded.buffer.length).toBe(9_850_000);
    // 9,850,000 bytes -> 10 s + 10 started MiB * 5 s: not the 10 s used for tiny files.
    expect(mockGetBinary).toHaveBeenCalledWith(expect.stringContaining("/documents/7/2/content"), { timeoutMs: 60_000 });
  });
});

describe("document upload — the zvoove size limit", () => {
  test("a document just above the limit is never sent: failed at precheck, no zvoove call at all", async () => {
    const tooBig = Buffer.alloc(ZVOOVE_EXPORT_MAX_BYTES + 1, 0x41);

    const result = await exportDocumentToCandidate(fileFor(tooBig));

    expect(result).toEqual({ outcome: "failed", failureStage: "precheck" });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("a document of exactly the limit is still sent", async () => {
    const exact = Buffer.alloc(ZVOOVE_EXPORT_MAX_BYTES, 0x41);
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 2 } });
    mockGetBinary.mockResolvedValue({ success: true, data: exact });

    expect((await exportDocumentToCandidate(fileFor(exact))).outcome).toBe("success");
  });

  test("the limit is strictly below zvoove's 10 MB", () => {
    expect(ZVOOVE_EXPORT_MAX_BYTES).toBeLessThan(10_000_000);
  });
});

describe("document upload — failure classification (candidate file upload step)", () => {
  test("HTTP 500: the outcome is uncertain, the upload is sent exactly once (never blindly retried), the stage and status are kept", async () => {
    vi.useFakeTimers();
    existingKontaktNoFiles();
    mockGet.mockResolvedValue(files([])); // every re-list: still no new file
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });

    const pending = exportDocumentToCandidate(fileFor(LARGE));
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toEqual({ outcome: "reconciliation_required", errorCode: "server_error", errorHttpStatus: 500, failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(mockPostJson).not.toHaveBeenCalled();
  });

  test("HTTP 413: a definitive rejection — failed (not reconciliation_required), status and stage kept, no read-back, no retry", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 413 } });

    const result = await exportDocumentToCandidate(fileFor(LARGE));

    expect(result).toEqual({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: 413, failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
    expect(mockGetBinary).not.toHaveBeenCalled();
  });

  test.each([400, 415, 422])("HTTP %i: a definitive rejection — failed, status and stage kept", async (status) => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status } });

    const result = await exportDocumentToCandidate(fileFor(SMALL));

    expect(result).toEqual({ outcome: "failed", errorCode: "unexpected_status", errorHttpStatus: status, failureStage: "file_upload" });
  });

  test("an undocumented status (409) is not assumed to be a rejection: uncertain, reconciled", async () => {
    vi.useFakeTimers();
    existingKontaktNoFiles();
    mockGet.mockResolvedValue(files([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 409 } });

    const pending = exportDocumentToCandidate(fileFor(SMALL));
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({ outcome: "reconciliation_required", errorHttpStatus: 409, failureStage: "file_upload" });
  });

  test("an upload timeout is uncertain: reconciliation_required with code timeout and no HTTP status", async () => {
    vi.useFakeTimers();
    existingKontaktNoFiles();
    mockGet.mockResolvedValue(files([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });

    const pending = exportDocumentToCandidate(fileFor(LARGE));
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toMatchObject({ outcome: "reconciliation_required", errorCode: "timeout", failureStage: "file_upload" });
    expect(result).not.toHaveProperty("errorHttpStatus", expect.anything());
  });

  test("the upload succeeded but the response was lost: the new file is found and checksum-verified -> success, no second upload", async () => {
    vi.useFakeTimers();
    mockGet
      .mockResolvedValueOnce(contacts([{ id: 7, contactTypeId: "AE" }]))
      .mockResolvedValueOnce(files([{ contactId: 7, contactDbId: 1 }])) // before
      .mockResolvedValue(files([{ contactId: 7, contactDbId: 1 }, { contactId: 7, contactDbId: 2 }])); // after: one new
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "network_error" } });
    mockGetBinary.mockResolvedValue({ success: true, data: LARGE });

    const pending = exportDocumentToCandidate(fileFor(LARGE));
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 2 });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });

  test("the upload answered but the read-back fails: reconciliation_required at file_readback, and the file identity is KEPT", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 3 } });
    mockGetBinary.mockResolvedValue({ success: false, error: { code: "timeout" } });

    const result = await exportDocumentToCandidate(fileFor(LARGE));

    expect(result).toEqual({
      outcome: "reconciliation_required",
      errorCode: "invalid_response",
      failureStage: "file_readback",
      zvooveKontaktId: 7,
      zvooveContactId: 7,
      zvooveContactDbId: 3,
    });
  });

  test("a read-back with different bytes is never success", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 4 } });
    mockGetBinary.mockResolvedValue({ success: true, data: SMALL });

    expect(await exportDocumentToCandidate(fileFor(LARGE))).toMatchObject({ outcome: "reconciliation_required", failureStage: "file_readback" });
  });
});

describe("document upload — earlier stages are labelled and keep the reason", () => {
  test("a failing Kontakt lookup is a clean failure at contact_lookup with Zvoove's code and status", async () => {
    mockGet.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 503 } });

    const result = await exportDocumentToCandidate(fileFor(SMALL));

    expect(result).toEqual({ outcome: "failed", errorCode: "server_error", errorHttpStatus: 503, failureStage: "contact_lookup" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("a failing file listing before the upload is a clean failure at file_listing; nothing is uploaded", async () => {
    mockGet
      .mockResolvedValueOnce(contacts([{ id: 7, contactTypeId: "AE" }]))
      .mockResolvedValueOnce({ success: false, error: { code: "timeout" } });

    const result = await exportDocumentToCandidate(fileFor(SMALL));

    expect(result).toEqual({ outcome: "failed", errorCode: "timeout", failureStage: "file_listing" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });
});

describe("failure diagnostics log", () => {
  test("every non-success outcome logs stage, route, status and file size — and nothing identifying", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 413 } });

    await exportDocumentToCandidate(fileFor(LARGE));

    const line = (consoleErrorSpy.mock.calls as unknown[][]).find((call) => call[0] === "zvoove_document_export_failure");
    expect(line?.[1]).toEqual({
      outcome: "failed",
      stage: "file_upload",
      route: "AE",
      errorCode: "unexpected_status",
      httpStatus: 413,
      fileSizeBytes: 9_850_000,
      correlationId: null,
    });
    const serialized = JSON.stringify(line);
    expect(serialized).not.toContain("100007136");
    expect(serialized).not.toContain("synthetic.pdf");
    expect(serialized).not.toContain(sha256(LARGE));
  });

  test("a success logs no failure line", async () => {
    existingKontaktNoFiles();
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 1 } });
    mockGetBinary.mockResolvedValue({ success: true, data: SMALL });

    await exportDocumentToCandidate(fileFor(SMALL));

    expect((consoleErrorSpy.mock.calls as unknown[][]).some((call) => call[0] === "zvoove_document_export_failure")).toBe(false);
  });
});
