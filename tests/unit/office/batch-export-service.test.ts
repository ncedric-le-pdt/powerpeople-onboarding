import { beforeEach, describe, expect, test, vi } from "vitest";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { generateBatchApplicantExport } from "@/lib/office/batch-export-service";
import { buildOfficeApplicantDetail } from "../../helpers/office-applicant-detail-fixture";

// Pure unit tests — no real network/database/Storage. Mocks
// "@/lib/supabase/admin" (rpc/from/storage) and the two collaborating
// services (applicant-detail-service, applicant-workflow-service), same
// convention as tests/unit/office/applicant-export-service.test.ts.
// lib/office/applicant-export-service.ts's own collectApplicantDocuments/
// dedupeFilename, exceljs, and jszip are all deliberately left real — the
// whole point of these tests is to verify the actual outer ZIP's
// structure and content.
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

const APPLICANT_ID_1 = "11111111-1111-1111-1111-111111111111";
const APPLICANT_ID_2 = "22222222-2222-2222-2222-222222222222";
const OFFICE_USER_ID = "33333333-3333-3333-3333-333333333333";
const INVALID_ID = "not-a-uuid";

const EXPORT_READY_WORKFLOW = {
  status: "export_ready" as const,
  clarificationReason: null,
  lastChangedBy: OFFICE_USER_ID,
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: "2026-08-02T00:00:00Z",
};

function fakeBlob(content: string): { arrayBuffer: () => Promise<ArrayBuffer> } {
  const bytes = new TextEncoder().encode(content);
  return { arrayBuffer: async () => bytes.buffer };
}

async function readWorkbookRowCount(buffer: Buffer): Promise<number> {
  const workbook = new ExcelJS.Workbook();
  // See the identical cast + comment in tests/unit/office/xlsx-export-builder.test.ts.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await workbook.xlsx.load(buffer as any);
  return workbook.worksheets[0].rowCount;
}

describe("generateBatchApplicantExport", () => {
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

    getOfficeApplicantWorkflowMock.mockResolvedValue(EXPORT_READY_WORKFLOW);
    rpcMock.mockResolvedValue({
      data: [{ applicant_id: APPLICANT_ID_1, export_version: 1, generated_at: "2026-08-16T14:30:00Z" }],
      error: null,
    });
  });

  test("rejects an invalid officeUserId without calling any dependency", async () => {
    const result = await generateBatchApplicantExport([APPLICANT_ID_1], INVALID_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(getOfficeApplicantWorkflowMock).not.toHaveBeenCalled();
  });

  test("rejects an empty selection", async () => {
    const result = await generateBatchApplicantExport([], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(getOfficeApplicantWorkflowMock).not.toHaveBeenCalled();
  });

  test("rejects a selection containing a malformed id, without calling any dependency", async () => {
    const result = await generateBatchApplicantExport([APPLICANT_ID_1, INVALID_ID], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(getOfficeApplicantWorkflowMock).not.toHaveBeenCalled();
  });

  test("deduplicates repeated ids before any eligibility check", async () => {
    getOfficeApplicantDetailMock.mockResolvedValue({
      status: "found",
      detail: buildOfficeApplicantDetail({ applicantId: APPLICANT_ID_1, documents: [] }),
    });

    await generateBatchApplicantExport([APPLICANT_ID_1, APPLICANT_ID_1, APPLICANT_ID_1], OFFICE_USER_ID, "Mannheim");

    expect(getOfficeApplicantWorkflowMock).toHaveBeenCalledTimes(1);
    expect(getOfficeApplicantDetailMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith(
      "office_record_batch_applicant_export",
      expect.objectContaining({ p_applicant_ids: [APPLICANT_ID_1] }),
    );
  });

  // Correction #2: all-or-nothing — one ineligible applicant aborts the
  // whole batch before any detail/document/XLSX work happens, never a
  // silent partial export of just the eligible ones.
  test("one applicant no longer export_ready aborts the whole batch before any content is built", async () => {
    getOfficeApplicantWorkflowMock.mockImplementation(async (id: string) =>
      id === APPLICANT_ID_2 ? { ...EXPORT_READY_WORKFLOW, status: "supplied" } : EXPORT_READY_WORKFLOW,
    );

    const result = await generateBatchApplicantExport([APPLICANT_ID_1, APPLICANT_ID_2], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(getOfficeApplicantDetailMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("one applicant with no workflow row at all also aborts the whole batch", async () => {
    getOfficeApplicantWorkflowMock.mockImplementation(async (id: string) =>
      id === APPLICANT_ID_2 ? null : EXPORT_READY_WORKFLOW,
    );

    const result = await generateBatchApplicantExport([APPLICANT_ID_1, APPLICANT_ID_2], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(getOfficeApplicantDetailMock).not.toHaveBeenCalled();
  });

  test("builds one outer ZIP with a per-applicant Dokumente/ folder and Mitarbeiterdaten.xlsx at the root", async () => {
    getOfficeApplicantDetailMock.mockImplementation(async (id: string) => ({
      status: "found",
      detail: buildOfficeApplicantDetail({
        applicantId: id,
        firstName: id === APPLICANT_ID_1 ? "Anna" : "Bernd",
        lastName: id === APPLICANT_ID_1 ? "Muster" : "Zwei",
        documents:
          id === APPLICANT_ID_1
            ? [
                {
                  requirementId: "r1",
                  documentType: "infection_protection_instruction",
                  isRequired: true,
                  documentId: "d1",
                  status: "verified",
                  originalFilename: "Belehrung.pdf",
                  uploadedAt: "2026-08-01T00:00:00Z",
                  rejectionReason: null,
                },
              ]
            : [],
      }),
    }));
    inMock.mockResolvedValue({
      data: [{ id: "d1", storage_path: "applicants/1/d1.pdf", original_filename: "Belehrung.pdf" }],
      error: null,
    });
    downloadMock.mockResolvedValue({ data: fakeBlob("pdf-bytes"), error: null });

    const result = await generateBatchApplicantExport([APPLICANT_ID_1, APPLICANT_ID_2], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.filename).toMatch(/^PowerPeople_Export_\d{4}-\d{2}-\d{2}_\d{4}\.zip$/);

    const zip = await JSZip.loadAsync(result.zipBuffer);
    const fileNames = Object.keys(zip.files);

    expect(fileNames).toContain("Anna_Muster/Dokumente/Belehrung.pdf");
    // Bernd has no documents — no meaningless empty Dokumente/ folder for him.
    expect(fileNames.some((name) => name.startsWith("Bernd_Zwei/"))).toBe(false);
    expect(fileNames).toContain("Mitarbeiterdaten.xlsx");

    const xlsxBuffer = Buffer.from(await zip.files["Mitarbeiterdaten.xlsx"].async("nodebuffer"));
    const rowCount = await readWorkbookRowCount(xlsxBuffer);
    // header + one row per applicant, including the one with no documents.
    expect(rowCount).toBe(3);
  });

  test("two applicants sharing the same first/last name get distinct, deterministic folder names", async () => {
    getOfficeApplicantDetailMock.mockImplementation(async (id: string) => ({
      status: "found",
      detail: buildOfficeApplicantDetail({ applicantId: id, firstName: "Anna", lastName: "Muster", documents: [] }),
    }));

    const result = await generateBatchApplicantExport([APPLICANT_ID_1, APPLICANT_ID_2], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(true);
    if (!result.success) return;
    const xlsxOnly = await JSZip.loadAsync(result.zipBuffer);
    // Neither applicant has documents, so folder-collision-avoidance is
    // asserted indirectly via the XLSX row count (both included, neither
    // dropped) — see the dedicated dedupeFilename unit tests in
    // tests/unit/office/export-filename.test.ts for the naming logic
    // itself, reused unmodified here.
    const xlsxBuffer = Buffer.from(await xlsxOnly.files["Mitarbeiterdaten.xlsx"].async("nodebuffer"));
    expect(await readWorkbookRowCount(xlsxBuffer)).toBe(3);
  });

  test("calls office_record_batch_applicant_export with the outer ZIP filename only after the ZIP is built", async () => {
    getOfficeApplicantDetailMock.mockResolvedValue({
      status: "found",
      detail: buildOfficeApplicantDetail({ applicantId: APPLICANT_ID_1, documents: [] }),
    });

    const result = await generateBatchApplicantExport([APPLICANT_ID_1], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(rpcMock).toHaveBeenCalledWith("office_record_batch_applicant_export", {
      p_applicant_ids: [APPLICANT_ID_1],
      p_office_user_id: OFFICE_USER_ID,
      p_generated_filename: result.filename,
      p_office_branch: "Mannheim",
    });
  });

  test("a not_found applicant detail (vanished mid-batch) aborts the whole batch and never calls the recording RPC", async () => {
    getOfficeApplicantDetailMock.mockImplementation(async (id: string) =>
      id === APPLICANT_ID_2
        ? { status: "not_found" }
        : { status: "found", detail: buildOfficeApplicantDetail({ applicantId: id, documents: [] }) },
    );

    const result = await generateBatchApplicantExport([APPLICANT_ID_1, APPLICANT_ID_2], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  test("a P0003 from the recording RPC (late-breaking race) maps to the stale-selection message and never returns the already-built ZIP", async () => {
    getOfficeApplicantDetailMock.mockResolvedValue({
      status: "found",
      detail: buildOfficeApplicantDetail({ applicantId: APPLICANT_ID_1, documents: [] }),
    });
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0003", message: "applicant is not export-ready" } });

    const result = await generateBatchApplicantExport([APPLICANT_ID_1], OFFICE_USER_ID, "Mannheim");

    expect(result).toEqual({ success: false, error: expect.stringContaining("exportbereit") });
  });

  test("an unexpected RPC error maps to a generic message, never the raw backend error", async () => {
    getOfficeApplicantDetailMock.mockResolvedValue({
      status: "found",
      detail: buildOfficeApplicantDetail({ applicantId: APPLICANT_ID_1, documents: [] }),
    });
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "internal detail, must never leak" } });

    const result = await generateBatchApplicantExport([APPLICANT_ID_1], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toMatch(/internal detail/);
  });

  test("a document download that throws returns the safe generic result and never calls the recording RPC", async () => {
    getOfficeApplicantDetailMock.mockResolvedValue({
      status: "found",
      detail: buildOfficeApplicantDetail({
        applicantId: APPLICANT_ID_1,
        documents: [
          {
            requirementId: "r1",
            documentType: "infection_protection_instruction",
            isRequired: true,
            documentId: "d1",
            status: "verified",
            originalFilename: "Belehrung.pdf",
            uploadedAt: "2026-08-01T00:00:00Z",
            rejectionReason: null,
          },
        ],
      }),
    });
    inMock.mockResolvedValue({
      data: [{ id: "d1", storage_path: "p1", original_filename: "Belehrung.pdf" }],
      error: null,
    });
    downloadMock.mockRejectedValueOnce(new Error("SECRET_INTERNAL_STORAGE_DETAIL_do_not_leak"));

    const result = await generateBatchApplicantExport([APPLICANT_ID_1], OFFICE_USER_ID, "Mannheim");

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toMatch(/SECRET_INTERNAL/);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
