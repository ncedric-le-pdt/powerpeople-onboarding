import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { exportDocumentToCandidate } from "@/lib/zvoove/outbound/candidate-document-adapter";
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

// The Einreichungsnachweis goes through the SAME candidate adapter as every document, as Kontakt
// type PE with subject PE. All Zvoove calls here are mocks: no network.
const BYTES = Buffer.from("%PDF-receipt");
const SHA = createHash("sha256").update(BYTES).digest("hex");
const RECEIPT = {
  candidateResourceId: "100007136",
  kontaktType: "PE" as const,
  fileBuffer: BYTES,
  filename: "Einreichungsnachweis_2026-10-14.pdf",
  mimeType: "application/pdf",
  expectedSha256: SHA,
};

let operatorSnapshot: string | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  operatorSnapshot = process.env.ZVOOVE_CONTACT_OPERATOR_ID;
  process.env.ZVOOVE_CONTACT_OPERATOR_ID = "SYS";
});
afterEach(() => {
  if (operatorSnapshot === undefined) delete process.env.ZVOOVE_CONTACT_OPERATOR_ID;
  else process.env.ZVOOVE_CONTACT_OPERATOR_ID = operatorSnapshot;
});

describe("receipt as Kontakt type PE / subject PE (mocked tenant)", () => {
  test("creates exactly one PE Kontakt with subject PE, uploads the PDF and verifies the read-back", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: [] }).mockResolvedValueOnce({ success: true, data: [] });
    mockPostJson.mockResolvedValue({ success: true, data: 21 });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 21, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(mockPostJson).toHaveBeenCalledWith(expect.stringMatching(/\/v2\/candidates\/.*\/contacts$/), {
      contactTypeId: "PE",
      subject: "PE",
      completed: true,
      contactOperatorId: "SYS",
    });
    expect(mockPostMultipart).toHaveBeenCalledWith(
      expect.stringMatching(/\/contacts\/files$/),
      { ContactId: "21", FileType: "File" },
      { buffer: BYTES, filename: "Einreichungsnachweis_2026-10-14.pdf", mimeType: "application/pdf" },
      expect.anything(),
    );
    expect(result).toEqual({ outcome: "success", zvooveKontaktId: 21, zvooveContactId: 21, zvooveContactDbId: 0 });
  });

  test("does NOT reuse a manually created PE Kontakt with a descriptive Thema: creates one PE / PE Kontakt", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 7, contactTypeId: "PE", subject: "Manuell angelegt PE" }] })
      .mockResolvedValueOnce({ success: true, data: [] });
    mockPostJson.mockResolvedValue({ success: true, data: 22 });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 22, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(mockPostMultipart).toHaveBeenCalledWith(
      expect.anything(),
      { ContactId: "22", FileType: "File" },
      expect.anything(),
      expect.anything(),
    );
    expect(result).toMatchObject({ outcome: "success", zvooveKontaktId: 22 });
  });

  test("AE / IS / GB keep reusing a Kontakt by type alone, whatever its subject", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 4, contactTypeId: "GB", subject: "Anderes Thema" }] })
      .mockResolvedValueOnce({ success: true, data: [] });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 4, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });

    const result = await exportDocumentToCandidate({ ...RECEIPT, kontaktType: "GB" });

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "success", zvooveKontaktId: 4 });
  });

  test("an uncertain PE create is reconciled only against a new Kontakt with Thema PE", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 7, contactTypeId: "PE", subject: "Manuell angelegt PE" }] })
      .mockResolvedValueOnce({
        success: true,
        data: [{ id: 7, contactTypeId: "PE", subject: "Manuell angelegt PE" }, { id: 30, contactTypeId: "PE", subject: "PE" }],
      })
      .mockResolvedValueOnce({ success: true, data: [] }); // file list before the upload
    mockPostJson.mockResolvedValue({ success: false, error: { code: "timeout" } });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 30, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(mockPostJson).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: "success", zvooveKontaktId: 30 });
  });

  test("reuses an existing PE / PE Kontakt and never creates a second one", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 9, contactTypeId: "PE", subject: "PE" }, { id: 4, contactTypeId: "GB" }] })
      .mockResolvedValueOnce({ success: true, data: [] });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 9, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: "success", zvooveKontaktId: 9 });
  });

  test("a tenant that rejects the PE Kontakt (HTTP 400) is a clean failure that sends no file", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: [] });
    mockPostJson.mockResolvedValue({ success: false, error: { code: "unexpected_status", status: 400 } });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(result).toMatchObject({ outcome: "failed", failureStage: "contact_create" });
    expect(mockPostMultipart).not.toHaveBeenCalled();
  });

  test("an uncertain upload is reconciliation_required (never a blind retry), exactly like any document", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 9, contactTypeId: "PE", subject: "PE" }] })
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValue({ success: true, data: [] });
    mockPostMultipart.mockResolvedValue({ success: false, error: { code: "server_error", status: 500 } });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(result).toMatchObject({ outcome: "reconciliation_required", failureStage: "file_upload" });
    expect(mockPostMultipart).toHaveBeenCalledTimes(1);
  });
});
