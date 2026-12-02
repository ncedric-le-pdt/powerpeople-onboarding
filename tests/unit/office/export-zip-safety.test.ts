// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from "vitest";
import JSZip from "jszip";
import { generateApplicantExport } from "@/lib/office/applicant-export-service";
import { generateBatchApplicantExport } from "@/lib/office/batch-export-service";
import { buildOfficeApplicantDetail } from "../../helpers/office-applicant-detail-fixture";

// What an applicant controls — file names and their own name — must never shape
// the paths inside a staff download. Real JSZip, mocked database and Storage.
const { rpcMock, rowsMock, downloadMock, detailMock, workflowMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  rowsMock: vi.fn(),
  downloadMock: vi.fn(),
  detailMock: vi.fn(),
  workflowMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: rpcMock,
    from: () => ({ select: () => ({ eq: () => ({ in: rowsMock }) }) }),
    storage: { from: () => ({ download: downloadMock }) },
  }),
}));
vi.mock("@/lib/office/applicant-detail-service", () => ({ getOfficeApplicantDetail: detailMock }));
vi.mock("@/lib/office/applicant-workflow-service", () => ({ getOfficeApplicantWorkflow: workflowMock }));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";
const STAFF_ID = "33333333-3333-3333-3333-333333333333";

const HOSTILE_NAMES = [
  "../../../../Windows/Start Menu/evil.exe",
  "..\\..\\evil.bat",
  "/etc/cron.d/job",
  "C:\\autoexec.bat",
  "..",
  ".bashrc",
  "CON",
  "Rechnung\u202Efdp.scr",
  "line\nbreak\u0000.pdf",
  `${"x".repeat(300)}.pdf`,
  "Foto.pdf",
  "foto.PDF",
  "FOTO.pdf",
];

const documentId = (index: number) => `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`;

function arrange(firstName = "Anna", lastName = "Muster") {
  detailMock.mockResolvedValue({
    status: "ok",
    detail: buildOfficeApplicantDetail({
      applicantId: APPLICANT_ID,
      firstName,
      lastName,
      documents: HOSTILE_NAMES.map((originalFilename, index) => ({
        documentId: documentId(index),
        documentType: "school_certificate",
        status: "verified" as const,
        originalFilename,
      })) as never,
    }),
  });
  rowsMock.mockResolvedValue({
    data: HOSTILE_NAMES.map((original_filename, index) => ({
      id: documentId(index),
      storage_path: `applicants/${APPLICANT_ID}/r/${documentId(index)}.pdf`,
      original_filename,
      side: null,
      document_type: "school_certificate",
      mime_type: "application/pdf",
    })),
    error: null,
  });
}

/** Entry names as stored in the archive, before any reader's own sanitising. */
async function entryNames(buffer: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(buffer);
  return Object.values(zip.files)
    .filter((file) => !file.dir)
    .map((file) => (file as unknown as { unsafeOriginalName?: string }).unsafeOriginalName ?? file.name);
}

function expectSafeEntry(path: string, folderDepth: number) {
  const parts = path.split("/");
  expect(parts).toHaveLength(folderDepth + 1);
  for (const part of parts) {
    expect(part).not.toBe("");
    expect(part.startsWith(".")).toBe(false);
    expect(part).not.toMatch(/[\\:*?"<>|\p{Cc}\p{Cf}]/u);
    expect(Buffer.byteLength(part)).toBeLessThanOrEqual(255);
  }
}

describe("staff ZIP downloads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    workflowMock.mockResolvedValue({ status: "export_ready" });
    rpcMock.mockResolvedValue({ data: null, error: null });
    downloadMock.mockImplementation(async (path: string) => ({ data: new Blob([path]), error: null }));
  });

  test("single export: every document is one safe entry inside Dokumente/, none lost", async () => {
    arrange();

    const result = await generateApplicantExport(APPLICANT_ID, STAFF_ID, "mannheim" as never);
    if (!result.success) throw new Error(result.error);
    const names = await entryNames(result.zipBuffer);

    expect(names).toHaveLength(HOSTILE_NAMES.length);
    for (const name of names) {
      expect(name.startsWith("Dokumente/")).toBe(true);
      expectSafeEntry(name, 1);
      expect(name.toLowerCase().endsWith(".pdf")).toBe(true);
    }
    // Unique even where the file system ignores case.
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
  });

  test.each([
    ["../..", "..\\evil"],
    [".hidden", "name/with/slashes"],
    ["\u202Eannа", "x".repeat(500)],
    ["CON", "."],
  ])("batch export: applicant name %j %j cannot leave the folder", async (firstName, lastName) => {
    arrange(firstName, lastName);

    const result = await generateBatchApplicantExport([APPLICANT_ID], STAFF_ID, "mannheim" as never);
    if (!result.success) throw new Error(result.error);
    const names = (await entryNames(result.zipBuffer)).filter((name) => name !== "Mitarbeiterdaten.xlsx");

    expect(names).toHaveLength(HOSTILE_NAMES.length);
    for (const name of names) {
      expectSafeEntry(name, 2);
      expect(name.split("/")[1]).toBe("Dokumente");
    }
    expect(result.filename).toMatch(/^PowerPeople_Export_[\d_-]+\.zip$/);
  });

  test("the single export's own file name stays a plain, bounded name", async () => {
    arrange("../../x", "y\r\n\u202E".repeat(200));

    const result = await generateApplicantExport(APPLICANT_ID, STAFF_ID, "mannheim" as never);
    if (!result.success) throw new Error(result.error);

    expectSafeEntry(result.filename, 0);
  });
});
