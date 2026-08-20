import { beforeEach, describe, expect, test, vi } from "vitest";
import { getOfficeApplicantExportHistory } from "@/lib/office/export-history-service";

// Pure unit tests — no real network/database. Same mocking convention as
// tests/unit/office/applicant-workflow-service.test.ts.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

describe("getOfficeApplicantExportHistory", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps rows to the camelCase DTO, in the order the RPC returns them", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          export_id: "eeeeeeee-1111-1111-1111-111111111111",
          generated_at: "2026-08-16T10:00:00Z",
          generated_filename: "Anna_Muster_2026-08-16_Export.zip",
          export_version: 2,
          generated_by_name: "Sabine Büro",
        },
        {
          export_id: "eeeeeeee-2222-2222-2222-222222222222",
          generated_at: "2026-08-15T10:00:00Z",
          generated_filename: "Anna_Muster_2026-08-15_Export.zip",
          export_version: 1,
          generated_by_name: null,
        },
      ],
      error: null,
    });

    const result = await getOfficeApplicantExportHistory(APPLICANT_ID);

    expect(result).toEqual([
      {
        exportId: "eeeeeeee-1111-1111-1111-111111111111",
        generatedAt: "2026-08-16T10:00:00Z",
        generatedFilename: "Anna_Muster_2026-08-16_Export.zip",
        exportVersion: 2,
        generatedByName: "Sabine Büro",
      },
      {
        exportId: "eeeeeeee-2222-2222-2222-222222222222",
        generatedAt: "2026-08-15T10:00:00Z",
        generatedFilename: "Anna_Muster_2026-08-15_Export.zip",
        exportVersion: 1,
        generatedByName: null,
      },
    ]);
    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_export_history", { p_applicant_id: APPLICANT_ID });
  });

  test("returns an empty array for an applicant with no export history yet — not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantExportHistory(APPLICANT_ID);

    expect(result).toEqual([]);
  });

  test("a null data response also returns an empty array", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await getOfficeApplicantExportHistory(APPLICANT_ID);

    expect(result).toEqual([]);
  });

  test("an RPC error throws a generic error, never the raw backend detail", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "UNKNOWN", message: "internal detail, must never leak" },
    });

    await expect(getOfficeApplicantExportHistory(APPLICANT_ID)).rejects.toThrow(
      "Failed to load office applicant export history",
    );
  });
});
