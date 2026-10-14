import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  confirmStoredDocumentReplacement,
  confirmStoredDocumentUpload,
} from "@/lib/applicants/document-service";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";

// Shared confirm path for EVERY document type: the Storage object is
// verified, then confirm_document_upload runs. These tests pin the
// outcomes the applicant sees and that a failed verification never
// reaches the database confirmation (so nothing is falsely confirmed).
const { rowChain, infoMock, rpcMock } = vi.hoisted(() => ({
  rowChain: {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn(),
  },
  infoMock: vi.fn(),
  rpcMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => rowChain,
    rpc: rpcMock,
    storage: { from: () => ({ info: infoMock }) },
  }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const DOCUMENT_ID = "22222222-2222-2222-2222-222222222222";
const OLD_DOCUMENT_ID = "44444444-4444-4444-4444-444444444444";

function row(documentType: string, overrides: Record<string, unknown> = {}) {
  return {
    id: DOCUMENT_ID,
    applicant_id: APPLICANT_ID,
    requirement_id: "33333333-3333-3333-3333-333333333333",
    document_type: documentType,
    storage_path: `applicants/${APPLICANT_ID}/req/${DOCUMENT_ID}.pdf`,
    mime_type: "application/pdf",
    file_size: 2048,
    status: "pending_upload",
    ...overrides,
  };
}

const NOT_RECEIVED = "Die Datei ist nicht vollständig bei uns angekommen. Bitte laden Sie sie erneut hoch.";
const MISMATCH = "Die hochgeladene Datei stimmt nicht mit der ausgewählten Datei überein. Bitte laden Sie sie erneut hoch.";
const GENERIC =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

const ACTIVE_TYPES = DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => definition.documentType);

describe("confirmStoredDocumentUpload", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rowChain.maybeSingle.mockReset();
    infoMock.mockReset();
    rpcMock.mockReset();
    rpcMock.mockResolvedValue({ data: DOCUMENT_ID, error: null });
    infoMock.mockResolvedValue({ data: { size: 2048, contentType: "application/pdf" }, error: null });
  });

  test("covers every supported document type", () => {
    expect(ACTIVE_TYPES.length).toBeGreaterThan(0);
  });

  test.each(ACTIVE_TYPES)("confirms a verified upload of %s", async (documentType) => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(documentType), error: null });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("confirm_document_upload", {
      p_applicant_id: APPLICANT_ID,
      p_document_id: DOCUMENT_ID,
    });
  });

  test("a missing Storage object is reported accurately and never confirmed", async () => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0]), error: null });
    infoMock.mockResolvedValue({ data: null, error: { statusCode: "404", name: "StorageApiError" } });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({
      success: false,
      error: NOT_RECEIVED,
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test.each([
    ["size", { size: 1, contentType: "application/pdf" }],
    ["content type", { size: 2048, contentType: "image/png" }],
  ])("a %s mismatch is reported accurately and never confirmed", async (_label, info) => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0]), error: null });
    infoMock.mockResolvedValue({ data: info, error: null });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({
      success: false,
      error: MISMATCH,
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a database confirmation failure is an error, not a success", async () => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0]), error: null });
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003" } });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({
      success: false,
      error: GENERIC,
    });
  });

  test("confirming an already uploaded document is an idempotent success", async () => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0], { status: "uploaded" }), error: null });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({ success: true });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test.each(["superseded", "rejected", "verified"])("a %s document cannot be confirmed", async (status) => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0], { status }), error: null });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({
      success: false,
      error: GENERIC,
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("an unknown document is an error", async () => {
    rowChain.maybeSingle.mockResolvedValue({ data: null, error: null });

    await expect(confirmStoredDocumentUpload(APPLICANT_ID, DOCUMENT_ID)).resolves.toEqual({
      success: false,
      error: GENERIC,
    });
  });
});

describe("confirmStoredDocumentReplacement", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rowChain.maybeSingle.mockReset();
    infoMock.mockReset();
    rpcMock.mockReset();
    rpcMock.mockResolvedValue({ data: null, error: null });
  });

  test("a missing replacement object leaves the old document untouched", async () => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0]), error: null });
    infoMock.mockResolvedValue({ data: null, error: { statusCode: "404" } });

    await expect(
      confirmStoredDocumentReplacement(APPLICANT_ID, DOCUMENT_ID, OLD_DOCUMENT_ID),
    ).resolves.toEqual({ success: false, error: NOT_RECEIVED });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a verified replacement calls confirm_document_replacement", async () => {
    rowChain.maybeSingle.mockResolvedValue({ data: row(ACTIVE_TYPES[0]), error: null });
    infoMock.mockResolvedValue({ data: { size: 2048, contentType: "application/pdf" }, error: null });

    await expect(
      confirmStoredDocumentReplacement(APPLICANT_ID, DOCUMENT_ID, OLD_DOCUMENT_ID),
    ).resolves.toEqual({ success: true });
    expect(rpcMock).toHaveBeenCalledWith("confirm_document_replacement", {
      p_applicant_id: APPLICANT_ID,
      p_new_document_id: DOCUMENT_ID,
      p_replaced_document_id: OLD_DOCUMENT_ID,
    });
  });
});
