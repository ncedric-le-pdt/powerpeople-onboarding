import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createHash } from "node:crypto";
import { exportDocumentToCandidate, pickKontakt } from "@/lib/zvoove/outbound/candidate-document-adapter";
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

  test("reuses an existing PE Kontakt whatever its Thema, never creating a second one because the Thema differs", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 7, contactTypeId: "PE", subject: "Manuell angelegt PE" }] })
      .mockResolvedValueOnce({ success: true, data: [] });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 7, contactDbId: 3 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });

    const result = await exportDocumentToCandidate(RECEIPT);

    expect(mockPostJson).not.toHaveBeenCalled();
    expect(mockPostMultipart).toHaveBeenCalledWith(expect.anything(), { ContactId: "7", FileType: "File" }, expect.anything(), expect.anything());
    expect(result).toMatchObject({ outcome: "success", zvooveKontaktId: 7 });
  });

  test("a Kontakt with no Thema at all is reused too", async () => {
    mockGet.mockResolvedValueOnce({ success: true, data: [{ id: 8, contactTypeId: "PE", subject: null }] }).mockResolvedValueOnce({ success: true, data: [] });
    mockPostMultipart.mockResolvedValue({ success: true, data: { contactId: 8, contactDbId: 0 } });
    mockGetBinary.mockResolvedValue({ success: true, data: BYTES });
    expect(await exportDocumentToCandidate(RECEIPT)).toMatchObject({ outcome: "success", zvooveKontaktId: 8 });
    expect(mockPostJson).not.toHaveBeenCalled();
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

  test("an uncertain PE create is reconciled against the Kontakt that appeared, not the old one", async () => {
    mockGet
      .mockResolvedValueOnce({ success: true, data: [{ id: 3, contactTypeId: "GB" }] })
      .mockResolvedValueOnce({ success: true, data: [{ id: 3, contactTypeId: "GB" }, { id: 30, contactTypeId: "PE", subject: "PE" }] })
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

describe("pickKontakt: deterministic choice among several Kontakte of the type", () => {
  const c = (id: number, contactTypeId: string, subject?: string | null) => ({ id, contactTypeId, subject });

  test("none of the type: null, so exactly one is created", () => {
    expect(pickKontakt([], "PE")).toBeNull();
    expect(pickKontakt([c(1, "GB"), c(2, "AE")], "PE")).toBeNull();
  });

  test("a single PE Kontakt is chosen whatever its Thema", () => {
    for (const subject of ["PE", "Beschreibung", "", null, undefined]) expect(pickKontakt([c(5, "PE", subject)], "PE")?.id).toBe(5);
  });

  test("PowerPeople's own PE / PE Kontakt wins over descriptive ones, whatever the order or ids", () => {
    expect(pickKontakt([c(2, "PE", "Manuell"), c(9, "PE", "PE"), c(1, "PE", "Anderes")], "PE")?.id).toBe(9);
    expect(pickKontakt([c(9, "PE", "PE"), c(2, "PE", "Manuell")], "PE")?.id).toBe(9);
  });

  test("among several own Kontakte, or none of them, the lowest id wins; list order never matters", () => {
    expect(pickKontakt([c(12, "PE", "PE"), c(4, "PE", "PE"), c(8, "PE", "PE")], "PE")?.id).toBe(4);
    expect(pickKontakt([c(12, "PE", "A"), c(4, "PE", "B"), c(8, "PE", null)], "PE")?.id).toBe(4);
    expect(pickKontakt([c(8, "PE", "A"), c(12, "PE", "B"), c(4, "PE", "C")], "PE")?.id).toBe(4);
  });

  test("other types keep the first Kontakt of the type", () => {
    expect(pickKontakt([c(9, "GB"), c(2, "GB")], "GB")?.id).toBe(9);
  });
});
