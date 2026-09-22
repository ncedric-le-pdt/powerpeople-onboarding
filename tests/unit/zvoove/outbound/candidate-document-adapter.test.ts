import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
import { zvooveGet, zvooveGetBinary, zvoovePostJson, zvoovePostMultipart } from "@/lib/zvoove/http-client";

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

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

const CANDIDATE_ID = "100007136";
const FILE_BYTES = Buffer.from("x");
const CHECKSUM = sha256Hex(FILE_BYTES);
const FILE = { candidateResourceId: CANDIDATE_ID, kontaktType: "PA" as const, fileBuffer: FILE_BYTES, filename: "id.pdf", mimeType: "application/pdf", expectedSha256: CHECKSUM };

function contactsResponse(contacts: { id: number; contactTypeId: string }[]) {
  return { success: true as const, data: contacts };
}
function filesResponse(files: { contactId: number; contactDbId: number }[]) {
  return { success: true as const, data: files };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("exportDocumentToCandidate — Kontakt reuse policy", () => {
  test("reuses an existing Kontakt of the target type — never creates a second one", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }])) // list contacts
      .mockResolvedValueOnce(filesResponse([])); // list files (before upload)
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 5, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 0 });
  });

  test("creates exactly one Kontakt when none of the target type exists", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([])).mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: true, data: [7] });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(mockPostJson).toHaveBeenCalledWith(expect.stringContaining("/contacts"), [expect.objectContaining({ contactTypeId: "PA" })]);
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 7, zvooveContactId: 7, zvooveContactDbId: 0 });
  });

  test("a Kontakt-list read failure fails the whole export cleanly (no write ever attempted)", async () => {
    mockGet.mockResolvedValueOnce({ success: false, error: { code: "server_error", status: 500 } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "failed" });
    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });
});

describe("exportDocumentToCandidate — checksum verification", () => {
  test("upload succeeds but downloaded content does not match checksum -> reconciliation_required, never success", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 5, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("different content") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "reconciliation_required" });
  });

  test("a definitive upload failure (e.g. 404, the Kontakt not found) is a clean, safely-retryable failed — never reconciliation_required", async () => {
    mockGet.mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }])).mockResolvedValueOnce(filesResponse([]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "not_found", status: 404 } });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "failed" });
  });

  test("Ticket T11 pre-commit review: a 500 during upload is NOT a clean failure — it reconciles via before/after diff like a timeout", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
      .mockResolvedValueOnce(filesResponse([]))
      .mockResolvedValueOnce(filesResponse([{ contactId: 5, contactDbId: 1 }]));
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    mockGetBinary.mockResolvedValue({ success: true, data: FILE.fileBuffer });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 1 });
  });

  test("an unexpected_status during upload is also treated as ambiguous, never a clean failure", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
        .mockResolvedValueOnce(filesResponse([]))
        .mockResolvedValue(filesResponse([]));
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 418 } });

      const pending = exportDocumentToCandidate(FILE);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("exportDocumentToCandidate — ambiguous upload write", () => {
  test("a timeout during upload reconciles via before/after diff: exactly one new file + checksum match -> success", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
      .mockResolvedValueOnce(filesResponse([])) // before
      .mockResolvedValueOnce(filesResponse([{ contactId: 5, contactDbId: 1 }])); // after (reconcile re-list)
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 5, zvooveContactId: 5, zvooveContactDbId: 1 });
  });

  test("a network_error during upload with zero new files after reconciliation ends at reconciliation_required, never failed", async () => {
    vi.useFakeTimers();
    try {
      mockGet
        .mockResolvedValueOnce(contactsResponse([{ id: 5, contactTypeId: "PA" }]))
        .mockResolvedValueOnce(filesResponse([]))
        .mockResolvedValue(filesResponse([])); // every recheck still shows zero new files
      mockPostMultipart.mockResolvedValue({ success: false, error: { code: "network_error" } });

      const pending = exportDocumentToCandidate({ ...FILE, expectedSha256: CHECKSUM });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result).toEqual({ outcome: "reconciliation_required" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an ambiguous Kontakt creation reconciles by re-listing Kontakte", async () => {
    mockGet
      .mockResolvedValueOnce(contactsResponse([])) // before create
      .mockResolvedValueOnce(contactsResponse([{ id: 9, contactTypeId: "PA" }])) // reconcile re-list
      .mockResolvedValueOnce(filesResponse([]));
    mockPostJson.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 9, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: Buffer.from("x") });

    const result = await exportDocumentToCandidate(FILE);

    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 9, zvooveContactId: 9, zvooveContactDbId: 0 });
  });
});
