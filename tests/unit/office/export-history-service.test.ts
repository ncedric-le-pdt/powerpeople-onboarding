import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeApplicantExportHistory,
  listOfficeExportActivity,
  listOfficeExportHistory,
  parseExportHistoryPage,
} from "@/lib/office/export-history-service";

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

    const result = await getOfficeApplicantExportHistory(APPLICANT_ID, "Mannheim");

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
    expect(rpcMock).toHaveBeenCalledWith("office_get_applicant_export_history", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
  });

  test("returns an empty array for an applicant with no export history yet — not an error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    const result = await getOfficeApplicantExportHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([]);
  });

  test("a null data response also returns an empty array", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    const result = await getOfficeApplicantExportHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([]);
  });

  test("an RPC error throws a generic error, never the raw backend detail", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "UNKNOWN", message: "internal detail, must never leak" },
    });

    await expect(getOfficeApplicantExportHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office applicant export history",
    );
  });
});

describe("listOfficeExportHistory", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps a found page to the camelCase DTO, including applicant identity", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [
            {
              export_id: "eeeeeeee-1111-1111-1111-111111111111",
              applicant_id: APPLICANT_ID,
              first_name: "Anna",
              last_name: "Muster",
              generated_at: "2026-08-16T10:00:00Z",
              generated_filename: "PowerPeople_Export_2026-08-16_1430.zip",
              export_version: 1,
              generated_by_name: "Sabine Büro",
            },
          ],
          total_count: 1,
        },
      ],
      error: null,
    });

    const result = await listOfficeExportHistory("Mannheim", 1, 25);

    expect(result).toEqual({
      items: [
        {
          exportId: "eeeeeeee-1111-1111-1111-111111111111",
          applicantId: APPLICANT_ID,
          firstName: "Anna",
          lastName: "Muster",
          generatedAt: "2026-08-16T10:00:00Z",
          generatedFilename: "PowerPeople_Export_2026-08-16_1430.zip",
          exportVersion: 1,
          generatedByName: "Sabine Büro",
        },
      ],
      totalCount: 1,
      page: 1,
      pageSize: 25,
    });
    expect(rpcMock).toHaveBeenCalledWith("office_list_export_history", {
      p_page: 1,
      p_page_size: 25,
      p_office_branch: "Mannheim",
    });
  });

  test("defaults to page 1 / page size 25 when called with no arguments", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });

    await listOfficeExportHistory("Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_list_export_history", {
      p_page: 1,
      p_page_size: 25,
      p_office_branch: "Mannheim",
    });
  });

  test("an empty page (e.g. no exports anywhere yet) is a normal result, not an error", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });

    const result = await listOfficeExportHistory("Mannheim", 1, 25);

    expect(result.items).toEqual([]);
    expect(result.totalCount).toBe(0);
  });

  test("an RPC error throws a generic error, never the raw backend detail", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "UNKNOWN", message: "internal detail, must never leak" },
    });

    await expect(listOfficeExportHistory("Mannheim", 1, 25)).rejects.toThrow("Failed to list office export history");
  });

  test("a response missing the guaranteed one-row shape throws, rather than silently returning empty", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await expect(listOfficeExportHistory("Mannheim", 1, 25)).rejects.toThrow("Failed to list office export history");
  });

  test("total_count arriving as a string (Postgres bigint) is coerced to a number", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: "42" }], error: null });

    const result = await listOfficeExportHistory("Mannheim", 1, 25);

    expect(result.totalCount).toBe(42);
  });
});

describe("parseExportHistoryPage", () => {
  test("undefined falls back to page 1", () => {
    expect(parseExportHistoryPage(undefined)).toBe(1);
  });

  test("a valid numeric string is parsed", () => {
    expect(parseExportHistoryPage("3")).toBe(3);
  });

  test("takes the first value of an array param", () => {
    expect(parseExportHistoryPage(["2", "5"])).toBe(2);
  });

  test("a non-numeric value falls back to page 1", () => {
    expect(parseExportHistoryPage("not-a-number")).toBe(1);
  });

  test("zero falls back to page 1 (pages are 1-indexed)", () => {
    expect(parseExportHistoryPage("0")).toBe(1);
  });

  test("a negative value falls back to page 1", () => {
    expect(parseExportHistoryPage("-3")).toBe(1);
  });
});

describe("listOfficeExportActivity", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  const ZIP_RPC_ITEM = {
    kind: "zip",
    entry_id: "eeeeeeee-1111-1111-1111-111111111111",
    applicant_id: APPLICANT_ID,
    first_name: "Anna",
    last_name: "Muster",
    occurred_at: "2026-08-16T10:00:00Z",
    actor_name: "Sabine Büro",
    generated_filename: "Anna_Muster_2026-08-16_Export.zip",
    export_version: 1,
    status: null,
    error_code: null,
    personalnummer: null,
    attempted_fields: null,
    documents_total: null,
    documents_succeeded: null,
    documents_failed: null,
    documents_reconciliation_required: null,
  };

  const ZVOOVE_RPC_ITEM = {
    kind: "zvoove",
    entry_id: "aaaaaaaa-1111-1111-1111-111111111111",
    applicant_id: APPLICANT_ID,
    first_name: "Anna",
    last_name: "Muster",
    occurred_at: "2026-09-28T08:00:00Z",
    actor_name: null,
    generated_filename: null,
    export_version: null,
    status: "partial_success",
    scope: "documents_only",
    error_code: null,
    personalnummer: "100007164",
    attempted_fields: ["birthDate", "gender"],
    documents_total: 3,
    documents_succeeded: "1",
    documents_failed: 0,
    documents_reconciliation_required: 2,
  };

  test("maps ZIP and zvoove items into a discriminated union, preserving RPC order", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [ZVOOVE_RPC_ITEM, ZIP_RPC_ITEM], total_count: "2" }], error: null });

    const result = await listOfficeExportActivity("Mannheim", 1, 25);

    expect(result).toEqual({
      items: [
        {
          kind: "zvoove",
          entryId: "aaaaaaaa-1111-1111-1111-111111111111",
          applicantId: APPLICANT_ID,
          firstName: "Anna",
          lastName: "Muster",
          occurredAt: "2026-09-28T08:00:00Z",
          actorName: null,
          status: "partial_success",
          scope: "documents_only",
          errorCode: null,
          personalnummer: "100007164",
          attemptedFields: ["birthDate", "gender"],
          documents: { total: 3, succeeded: 1, failed: 0, reconciliationRequired: 2 },
        },
        {
          kind: "zip",
          entryId: "eeeeeeee-1111-1111-1111-111111111111",
          applicantId: APPLICANT_ID,
          firstName: "Anna",
          lastName: "Muster",
          occurredAt: "2026-08-16T10:00:00Z",
          actorName: "Sabine Büro",
          generatedFilename: "Anna_Muster_2026-08-16_Export.zip",
          exportVersion: 1,
        },
      ],
      totalCount: 2,
      page: 1,
      pageSize: 25,
    });
    expect(rpcMock).toHaveBeenCalledWith("office_list_export_activity", {
      p_page: 1,
      p_page_size: 25,
      p_office_branch: "Mannheim",
      p_search: null,
    });
  });

  test("a zvoove item with null attempted_fields maps to an empty list", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [{ ...ZVOOVE_RPC_ITEM, attempted_fields: null }], total_count: 1 }], error: null });

    const result = await listOfficeExportActivity("Mannheim");
    expect(result.items[0]).toMatchObject({ kind: "zvoove", attemptedFields: [] });
  });

  test("defaults to page 1 / page size 25", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: 0 }], error: null });

    await listOfficeExportActivity("Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_list_export_activity", { p_page: 1, p_page_size: 25, p_office_branch: "Mannheim", p_search: null });
  });

  test("an RPC error throws a generic error, never the raw backend detail", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "internal detail, must never leak" } });

    await expect(listOfficeExportActivity("Mannheim", 1, 25)).rejects.toThrow("Failed to list office export activity");
  });

  test.each([
    ["no row", []],
    ["missing items", [{ total_count: 1 }]],
    ["missing total_count", [{ items: [] }]],
  ])("an unexpected response shape (%s) throws", async (_label, data) => {
    rpcMock.mockResolvedValue({ data, error: null });

    await expect(listOfficeExportActivity("Mannheim", 1, 25)).rejects.toThrow("Failed to list office export activity");
  });

  test.each([
    ["an unknown kind", { ...ZIP_RPC_ITEM, kind: "pdf" }],
    ["a zip item without filename", { ...ZIP_RPC_ITEM, generated_filename: null }],
    ["a zvoove item with an unknown status", { ...ZVOOVE_RPC_ITEM, status: "exploded" }],
    ["a zvoove item without personalnummer", { ...ZVOOVE_RPC_ITEM, personalnummer: null }],
  ])("an unexpected item (%s) throws rather than rendering a half-populated row", async (_label, item) => {
    rpcMock.mockResolvedValue({ data: [{ items: [item], total_count: 1 }], error: null });

    await expect(listOfficeExportActivity("Mannheim", 1, 25)).rejects.toThrow("Failed to list office export activity");
  });
});
