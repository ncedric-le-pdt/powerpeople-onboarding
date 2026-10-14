import { beforeEach, describe, expect, test, vi } from "vitest";
import { getOfficeDashboardSummary, listOfficeDashboardNewApplicants } from "@/lib/office/dashboard-service";

// Pure unit tests — no real network/database. Same mocking convention
// as tests/unit/office/applicant-workflow-service.test.ts.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/office/not-attended-service", () => ({
  loadNotAttendedStates: async (statuses: Map<string, string>) =>
    new Map([...statuses.keys()].map((id) => [id, { notAttended: false, canMarkNotAttended: false }])),
}));
vi.mock("@/lib/office/document-not-required-service", () => ({
  listNotRequiredRequirementIds: async () => new Set<string>(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

const FULL_ROW = {
  count_new: 3,
  count_missing_info_requested: 1,
  count_supplied: 0,
  count_export_ready: 4,
  export_ready_applicants: [
    {
      applicant_id: APPLICANT_ID,
      first_name: "Bernd",
      last_name: "Zwei",
      export_ready_at: "2026-08-02T12:00:00Z",
    },
  ],
  exported_applicants: [
    {
      applicant_id: APPLICANT_ID,
      first_name: "Clara",
      last_name: "Drei",
      exported_at: "2026-08-03T12:00:00Z",
    },
  ],
};

describe("getOfficeDashboardSummary", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("maps a full row to the camelCase DTO", async () => {
    rpcMock.mockResolvedValue({ data: [FULL_ROW], error: null });

    const result = await getOfficeDashboardSummary("Mannheim");

    expect(result.counts).toEqual({
      new: 3,
      missingInfoRequested: 1,
      supplied: 0,
      exportReady: 4,
    });
    expect(result.exportReadyApplicants).toEqual([
      {
        applicantId: APPLICANT_ID,
        firstName: "Bernd",
        lastName: "Zwei",
        exportReadyAt: "2026-08-02T12:00:00Z",
      },
    ]);
    expect(result.exportedApplicants).toEqual([
      {
        applicantId: APPLICANT_ID,
        firstName: "Clara",
        lastName: "Drei",
        exportedAt: "2026-08-03T12:00:00Z",
      },
    ]);
    expect(rpcMock).toHaveBeenCalledWith("office_get_dashboard_summary", { p_office_branch: "Mannheim" });
  });

  test("all-zero counts and empty lists map correctly — zero is valid data, not an error", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          count_new: 0,
          count_missing_info_requested: 0,
          count_supplied: 0,
          count_export_ready: 0,
          export_ready_applicants: [],
          exported_applicants: [],
        },
      ],
      error: null,
    });

    const result = await getOfficeDashboardSummary("Mannheim");

    expect(result.counts).toEqual({
      new: 0,
      missingInfoRequested: 0,
      supplied: 0,
      exportReady: 0,
    });
    expect(result.exportReadyApplicants).toEqual([]);
    expect(result.exportedApplicants).toEqual([]);
  });

  test("string-typed count values (Postgres bigint over the wire) are coerced to numbers", async () => {
    rpcMock.mockResolvedValue({
      data: [{ ...FULL_ROW, count_new: "3", count_export_ready: "4" }],
      error: null,
    });

    const result = await getOfficeDashboardSummary("Mannheim");

    expect(result.counts.new).toBe(3);
    expect(result.counts.exportReady).toBe(4);
    expect(typeof result.counts.new).toBe("number");
  });

  test("a null list field maps to an empty array, not null", async () => {
    rpcMock.mockResolvedValue({
      data: [{ ...FULL_ROW, export_ready_applicants: null, exported_applicants: null }],
      error: null,
    });

    const result = await getOfficeDashboardSummary("Mannheim");

    expect(result.exportReadyApplicants).toEqual([]);
    expect(result.exportedApplicants).toEqual([]);
  });

  test("an RPC error throws a generic Error, never the raw message", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "boom, internal detail" } });

    await expect(getOfficeDashboardSummary("Mannheim")).rejects.toThrow();
    await expect(getOfficeDashboardSummary("Mannheim")).rejects.not.toThrow(/internal detail/);
  });

  test("a null data response throws, never silently returns zero counts", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });

    await expect(getOfficeDashboardSummary("Mannheim")).rejects.toThrow();
  });

  test("an empty array response (zero rows) throws — the RPC always returns exactly one row", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await expect(getOfficeDashboardSummary("Mannheim")).rejects.toThrow();
  });

  test("more than one row throws — a contract violation, not valid data", async () => {
    rpcMock.mockResolvedValue({ data: [FULL_ROW, FULL_ROW], error: null });

    await expect(getOfficeDashboardSummary("Mannheim")).rejects.toThrow();
  });
});

describe("listOfficeDashboardNewApplicants", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("asks the branch-scoped list RPC for status-new applicants only, one section's worth", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [
            {
              applicant_id: APPLICANT_ID,
              first_name: "Bugs",
              last_name: "Bunny",
              email: "bugs@example.invalid",
              status: "submitted",
              current_step: 7,
              current_status: null,
              last_activity_at: "2026-08-01T09:00:00Z",
              created_at: "2026-07-30T09:00:00Z",
              workflow_status: "new",
            },
          ],
          total_count: 1,
        },
      ],
      error: null,
    });

    const items = await listOfficeDashboardNewApplicants("Mannheim");

    expect(items.map((item) => item.applicantId)).toEqual([APPLICANT_ID]);
    expect(rpcMock).toHaveBeenCalledWith(
      "office_list_applicants",
      expect.objectContaining({
        p_workflow_status: ["new"],
        p_office_branch: "Mannheim",
        p_page: 1,
        p_page_size: 10,
      }),
    );
  });
});
