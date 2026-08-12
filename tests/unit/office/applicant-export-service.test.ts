import { beforeEach, describe, expect, test, vi } from "vitest";
import JSZip from "jszip";
import { generateApplicantExport } from "@/lib/office/applicant-export-service";
import { buildOfficeApplicantDetail } from "../../helpers/office-applicant-detail-fixture";

// Pure unit tests — no real network/database/Storage. "@/lib/supabase/admin"
// is mocked (rpc/from/storage), and every collaborating service
// (applicant-detail-service, applicant-workflow-service, profile-service)
// is mocked too, since their own RPC/query behavior is already covered
// by their own unit tests and by tests/integration/database/. jszip and
// pdfkit are deliberately left real (not mocked) — the whole point of
// these tests is to verify the actual generated ZIP's structure.
const {
  rpcMock,
  fromMock,
  selectMock,
  eqMock,
  inMock,
  storageFromMock,
  downloadMock,
  getOfficeApplicantDetailMock,
  getOfficeApplicantWorkflowMock,
  loadBankDetailsDraftMock,
  generatePersonalfragebogenPdfMock,
} = vi.hoisted(() => {
  const downloadMock = vi.fn();
  const storageFromMock = vi.fn(() => ({ download: downloadMock }));
  const inMock = vi.fn();
  const eqMock = vi.fn(() => ({ in: inMock }));
  const selectMock = vi.fn(() => ({ eq: eqMock }));
  const fromMock = vi.fn(() => ({ select: selectMock }));
  return {
    rpcMock: vi.fn(),
    fromMock,
    selectMock,
    eqMock,
    inMock,
    storageFromMock,
    downloadMock,
    getOfficeApplicantDetailMock: vi.fn(),
    getOfficeApplicantWorkflowMock: vi.fn(),
    loadBankDetailsDraftMock: vi.fn(),
    generatePersonalfragebogenPdfMock: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock, from: fromMock, storage: { from: storageFromMock } }),
}));
vi.mock("@/lib/office/applicant-detail-service", () => ({
  getOfficeApplicantDetail: getOfficeApplicantDetailMock,
}));
vi.mock("@/lib/office/applicant-workflow-service", () => ({
  getOfficeApplicantWorkflow: getOfficeApplicantWorkflowMock,
}));
vi.mock("@/lib/applicants/profile-service", () => ({
  loadBankDetailsDraft: loadBankDetailsDraftMock,
}));
// buildPersonalfragebogenSections stays real (pure, already covered by its
// own unit tests) — only generatePersonalfragebogenPdf is wrapped in a
// spy, defaulted to the real pdfkit implementation via importOriginal, so
// every existing test's real-PDF-in-a-real-ZIP behavior is unchanged and
// only the new "PDF generator throws" test below needs to override it.
vi.mock("@/lib/office/personalfragebogen-pdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/office/personalfragebogen-pdf")>();
  generatePersonalfragebogenPdfMock.mockImplementation(actual.generatePersonalfragebogenPdf);
  return {
    ...actual,
    generatePersonalfragebogenPdf: generatePersonalfragebogenPdfMock,
  };
});

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const INVALID_ID = "not-a-uuid";

const EXPORT_READY_WORKFLOW = {
  status: "export_ready" as const,
  clarificationReason: null,
  lastChangedBy: OFFICE_USER_ID,
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-02T00:00:00Z",
};

const UNMASKED_BANK_DETAILS = { accountHolder: "Anna Muster", iban: "DE89370400440532013000", taxId: "12345678901" };

function fakeBlob(content: string): { arrayBuffer: () => Promise<ArrayBuffer> } {
  const bytes = new TextEncoder().encode(content);
  return { arrayBuffer: async () => bytes.buffer };
}

describe("generateApplicantExport", () => {
  beforeEach(() => {
    rpcMock.mockReset();
    fromMock.mockClear();
    selectMock.mockClear();
    eqMock.mockClear();
    inMock.mockReset();
    storageFromMock.mockClear();
    downloadMock.mockReset();
    getOfficeApplicantDetailMock.mockReset();
    getOfficeApplicantWorkflowMock.mockReset();
    loadBankDetailsDraftMock.mockReset();
    // .mockClear() only, deliberately not .mockReset(): this mock's
    // default implementation is the real pdfkit generator (wired up
    // once in the vi.mock factory above via importOriginal) — resetting
    // it here would wipe that passthrough for every other test in this
    // file, not just the ones that override it.
    generatePersonalfragebogenPdfMock.mockClear();

    getOfficeApplicantWorkflowMock.mockResolvedValue(EXPORT_READY_WORKFLOW);
    loadBankDetailsDraftMock.mockResolvedValue(UNMASKED_BANK_DETAILS);
    rpcMock.mockResolvedValue({
      data: [{ export_version: 1, generated_at: "2026-08-15T10:00:00Z" }],
      error: null,
    });
  });

  test("rejects an invalid applicantId without calling any dependency", async () => {
    const result = await generateApplicantExport(INVALID_ID, OFFICE_USER_ID);

    expect(result.success).toBe(false);
    expect(getOfficeApplicantDetailMock).not.toHaveBeenCalled();
  });

  test("rejects an invalid officeUserId without calling any dependency", async () => {
    const result = await generateApplicantExport(APPLICANT_ID, INVALID_ID);

    expect(result.success).toBe(false);
    expect(getOfficeApplicantDetailMock).not.toHaveBeenCalled();
  });

  test("not export_ready is a fast-fail: rejected before any detail/PDF/ZIP work happens", async () => {
    getOfficeApplicantWorkflowMock.mockResolvedValue({ ...EXPORT_READY_WORKFLOW, status: "approved" });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(false);
    expect(getOfficeApplicantDetailMock).not.toHaveBeenCalled();
  });

  test("no workflow row at all is treated the same as not export_ready", async () => {
    getOfficeApplicantWorkflowMock.mockResolvedValue(null);

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(false);
    expect(getOfficeApplicantDetailMock).not.toHaveBeenCalled();
  });

  test("applicant not found returns a generic error", async () => {
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "not_found" });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(false);
  });

  test("builds a ZIP with the PDF at the root and an empty Dokumente/ folder when no documents exist", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      firstName: "Anna",
      lastName: "Muster",
      documents: [],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.filename).toMatch(/^Anna_Muster_\d{4}-\d{2}-\d{2}_Export\.zip$/);

    const zip = await JSZip.loadAsync(result.zipBuffer);
    const fileNames = Object.keys(zip.files);
    expect(fileNames).toContain("Anna_Muster_Personalfragebogen.pdf");
    expect(fileNames).toContain("Dokumente/");
    // No nested ZIP anywhere in the archive.
    expect(fileNames.some((name) => name.endsWith(".zip"))).toBe(false);
  });

  test("includes an uploaded document under Dokumente/, using its original filename", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      documents: [
        {
          requirementId: "r1",
          documentType: "identity_document",
          isRequired: true,
          documentId: "d1",
          status: "verified",
          originalFilename: "Reisepass.pdf",
          uploadedAt: "2026-08-01T00:00:00Z",
          rejectionReason: null,
        },
      ],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });
    inMock.mockResolvedValue({
      data: [{ id: "d1", storage_path: "applicants/1/d1.pdf", original_filename: "Reisepass.pdf" }],
      error: null,
    });
    downloadMock.mockResolvedValue({ data: fakeBlob("pdf-bytes"), error: null });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const zip = await JSZip.loadAsync(result.zipBuffer);
    expect(Object.keys(zip.files)).toContain("Dokumente/Reisepass.pdf");
    expect(storageFromMock).toHaveBeenCalledWith("applicant-documents");
    expect(downloadMock).toHaveBeenCalledWith("applicants/1/d1.pdf");
  });

  test("skips a document that was never uploaded (documentId null) — never queries Storage for it", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      documents: [
        {
          requirementId: "r1",
          documentType: "identity_document",
          isRequired: true,
          documentId: null,
          status: null,
          originalFilename: null,
          uploadedAt: null,
          rejectionReason: null,
        },
      ],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(true);
    expect(inMock).not.toHaveBeenCalled();
    expect(downloadMock).not.toHaveBeenCalled();
  });

  test("skips a pending_upload document — its Storage object isn't guaranteed to exist", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      documents: [
        {
          requirementId: "r1",
          documentType: "identity_document",
          isRequired: true,
          documentId: "d1",
          status: "pending_upload",
          originalFilename: null,
          uploadedAt: null,
          rejectionReason: null,
        },
      ],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(true);
    expect(inMock).not.toHaveBeenCalled();
  });

  test("two documents sharing the same original filename are deduped inside Dokumente/, not silently collided", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      documents: [
        {
          requirementId: "r1",
          documentType: "identity_document",
          isRequired: true,
          documentId: "d1",
          status: "verified",
          originalFilename: "Foto.jpg",
          uploadedAt: "x",
          rejectionReason: null,
        },
        {
          requirementId: "r2",
          documentType: "residence_permit",
          isRequired: false,
          documentId: "d2",
          status: "verified",
          originalFilename: "Foto.jpg",
          uploadedAt: "x",
          rejectionReason: null,
        },
      ],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });
    inMock.mockResolvedValue({
      data: [
        { id: "d1", storage_path: "p1", original_filename: "Foto.jpg" },
        { id: "d2", storage_path: "p2", original_filename: "Foto.jpg" },
      ],
      error: null,
    });
    downloadMock.mockResolvedValue({ data: fakeBlob("bytes"), error: null });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const zip = await JSZip.loadAsync(result.zipBuffer);
    expect(Object.keys(zip.files)).toEqual(
      expect.arrayContaining(["Dokumente/Foto.jpg", "Dokumente/Foto (2).jpg"]),
    );
  });

  test("a Storage download failure for one document is skipped, not a hard failure for the whole export", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      documents: [
        {
          requirementId: "r1",
          documentType: "identity_document",
          isRequired: true,
          documentId: "d1",
          status: "verified",
          originalFilename: "Reisepass.pdf",
          uploadedAt: "x",
          rejectionReason: null,
        },
      ],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });
    inMock.mockResolvedValue({
      data: [{ id: "d1", storage_path: "p1", original_filename: "Reisepass.pdf" }],
      error: null,
    });
    downloadMock.mockResolvedValue({ data: null, error: { name: "StorageError" } });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(true);
    if (!result.success) return;
    const zip = await JSZip.loadAsync(result.zipBuffer);
    expect(Object.keys(zip.files)).not.toContain("Dokumente/Reisepass.pdf");
  });

  test("calls office_record_applicant_export with the generated ZIP filename only after the ZIP is built", async () => {
    const detail = buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      firstName: "Anna",
      lastName: "Muster",
      documents: [],
    });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });

    await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(rpcMock).toHaveBeenCalledWith("office_record_applicant_export", {
      p_applicant_id: APPLICANT_ID,
      p_office_user_id: OFFICE_USER_ID,
      p_generated_filename: expect.stringMatching(/^Anna_Muster_\d{4}-\d{2}-\d{2}_Export\.zip$/),
    });
  });

  test("a P0003 from the recording RPC maps to the not-export-ready message", async () => {
    const detail = buildOfficeApplicantDetail({ applicantId: APPLICANT_ID, documents: [] });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", message: "applicant is not export-ready" } });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result).toEqual({ success: false, error: expect.stringContaining("exportbereit") });
  });

  test("an unexpected RPC error maps to a generic message, never the raw backend error", async () => {
    const detail = buildOfficeApplicantDetail({ applicantId: APPLICANT_ID, documents: [] });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "internal detail, must never leak" } });

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toMatch(/internal detail/);
  });

  test("a missing bank-details row returns a generic error", async () => {
    const detail = buildOfficeApplicantDetail({ applicantId: APPLICANT_ID, documents: [] });
    getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail });
    loadBankDetailsDraftMock.mockResolvedValue(null);

    const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

    expect(result.success).toBe(false);
  });

  // Follow-up hardening: PDF generation, document download, and ZIP
  // serialization are the three steps wrapped in generateApplicantExport's
  // own try/catch (lib/office/applicant-export-service.ts) so an
  // unexpected throw there — as opposed to the anticipated, already-typed
  // failure modes covered above — still produces the same safe, generic,
  // German result instead of an uncaught exception. In every case here,
  // office_record_applicant_export must never be called: a throw during
  // assembly means no complete package exists, so no history row may be
  // recorded for it (same "no orphan row" guarantee as every other
  // failure path in this service).
  describe("unexpected PDF/ZIP/document-assembly failures", () => {
    const GENERIC_ERROR_MESSAGE = "Der Export konnte nicht erstellt werden. Bitte versuchen Sie es erneut.";

    function readyDetail() {
      return buildOfficeApplicantDetail({
        applicantId: APPLICANT_ID,
        documents: [
          {
            requirementId: "r1",
            documentType: "identity_document",
            isRequired: true,
            documentId: "d1",
            status: "verified",
            originalFilename: "Reisepass.pdf",
            uploadedAt: "2026-08-01T00:00:00Z",
            rejectionReason: null,
          },
        ],
      });
    }

    test("the PDF generator throwing returns the safe generic result and never calls the recording RPC", async () => {
      getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail: readyDetail() });
      inMock.mockResolvedValue({
        data: [{ id: "d1", storage_path: "p1", original_filename: "Reisepass.pdf" }],
        error: null,
      });
      downloadMock.mockResolvedValue({ data: fakeBlob("bytes"), error: null });
      generatePersonalfragebogenPdfMock.mockRejectedValueOnce(
        new Error("SECRET_INTERNAL_PDFKIT_DETAIL_do_not_leak"),
      );

      const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

      expect(result).toEqual({ success: false, error: GENERIC_ERROR_MESSAGE });
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test("a document download that throws (not merely returns an error field) returns the safe generic result and never calls the recording RPC", async () => {
      getOfficeApplicantDetailMock.mockResolvedValue({ status: "found", detail: readyDetail() });
      inMock.mockResolvedValue({
        data: [{ id: "d1", storage_path: "p1", original_filename: "Reisepass.pdf" }],
        error: null,
      });
      downloadMock.mockRejectedValueOnce(new Error("SECRET_INTERNAL_STORAGE_DETAIL_do_not_leak"));

      const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

      expect(result).toEqual({ success: false, error: GENERIC_ERROR_MESSAGE });
      expect(rpcMock).not.toHaveBeenCalled();
    });

    test("ZIP serialization (zip.generateAsync) throwing returns the safe generic result and never calls the recording RPC", async () => {
      getOfficeApplicantDetailMock.mockResolvedValue({
        status: "found",
        detail: buildOfficeApplicantDetail({ applicantId: APPLICANT_ID, documents: [] }),
      });
      const generateAsyncSpy = vi
        .spyOn(JSZip.prototype, "generateAsync")
        .mockRejectedValueOnce(new Error("SECRET_INTERNAL_JSZIP_DETAIL_do_not_leak"));

      try {
        const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

        expect(result).toEqual({ success: false, error: GENERIC_ERROR_MESSAGE });
        expect(rpcMock).not.toHaveBeenCalled();
      } finally {
        generateAsyncSpy.mockRestore();
      }
    });

    test("the raw thrown error text never reaches the browser-facing result, regardless of which step failed", async () => {
      getOfficeApplicantDetailMock.mockResolvedValue({
        status: "found",
        detail: buildOfficeApplicantDetail({ applicantId: APPLICANT_ID, documents: [] }),
      });
      generatePersonalfragebogenPdfMock.mockRejectedValueOnce(
        new Error("filesystem path /var/secret, storage_path applicants/1/x.pdf, token abc123"),
      );

      const result = await generateApplicantExport(APPLICANT_ID, OFFICE_USER_ID);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error).toBe(GENERIC_ERROR_MESSAGE);
      expect(result.error).not.toMatch(/var\/secret|storage_path|token|abc123/);
    });
  });
});
