import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeBelehrungEmployee,
  getOfficeBelehrungenCounts,
  listOfficeBelehrungen,
} from "@/lib/office/belehrungen-service";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ rpc: rpcMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  rpcMock.mockReset();
});

describe("getOfficeBelehrungenCounts", () => {
  test("maps the summary row (bigint counts arrive as strings) and scopes the RPC to the branch", async () => {
    rpcMock.mockResolvedValue({
      data: [{ count_exportiert: "12", count_geschickt: 3, count_noch_offen: 0, count_abgegeben: "7" }],
      error: null,
    });

    await expect(getOfficeBelehrungenCounts("Mannheim")).resolves.toEqual({
      exportiert: 12,
      geschickt: 3,
      noch_offen: 0,
      abgegeben: 7,
    });
    expect(rpcMock).toHaveBeenCalledWith("office_get_belehrungen_summary", { p_office_branch: "Mannheim" });
  });

  test.each([
    ["an RPC error", { data: null, error: { code: "XX000" } }],
    ["no row", { data: [], error: null }],
  ])("throws a generic error on %s instead of returning zero counts", async (_label, response) => {
    rpcMock.mockResolvedValue(response);
    await expect(getOfficeBelehrungenCounts("Mannheim")).rejects.toThrow("Failed to load Belehrungen summary");
  });
});

describe("listOfficeBelehrungen", () => {
  test("maps items to camelCase and passes view, page and branch to the RPC", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [
            {
              applicant_id: APPLICANT_ID,
              first_name: "Erika",
              last_name: "Muster",
              personalnummer: "100234",
              exported_at: "2026-10-01T10:00:00Z",
              cycle_status: null,
              invited_at: null,
              folgebelehrung_completed_at: null,
              sicherheitsbelehrung_completed_at: null,
              submitted_at: null,
              next_renewal_due_on: null,
            },
          ],
          total_count: "1",
        },
      ],
      error: null,
    });

    const result = await listOfficeBelehrungen("Mannheim", "geschickt", 2);

    expect(rpcMock).toHaveBeenCalledWith("office_list_belehrungen", {
      p_view: "geschickt",
      p_page: 2,
      p_page_size: 25,
      p_office_branch: "Mannheim",
    });
    expect(result).toMatchObject({ totalCount: 1, page: 2, pageSize: 25 });
    expect(result.items[0]).toMatchObject({ applicantId: APPLICANT_ID, personalnummer: "100234", firstName: "Erika" });
  });

  test("throws on an RPC error or malformed response — never an empty list", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(listOfficeBelehrungen("Mannheim", "exportiert", 1)).rejects.toThrow("Failed to list Belehrungen");

    rpcMock.mockResolvedValue({ data: [{ items: "nope", total_count: 1 }], error: null });
    await expect(listOfficeBelehrungen("Mannheim", "exportiert", 1)).rejects.toThrow("Failed to list Belehrungen");
  });
});

describe("getOfficeBelehrungEmployee", () => {
  test("returns exactly name, Personalnummer, email and phone", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          applicant_id: APPLICANT_ID,
          first_name: "Erika",
          last_name: "Muster",
          personalnummer: "100234",
          email: "erika@example.invalid",
          phone: "+49 170 1234567",
        },
      ],
      error: null,
    });

    await expect(getOfficeBelehrungEmployee(APPLICANT_ID, "Mannheim")).resolves.toEqual({
      applicantId: APPLICANT_ID,
      firstName: "Erika",
      lastName: "Muster",
      personalnummer: "100234",
      email: "erika@example.invalid",
      phone: "+49 170 1234567",
    });
    expect(rpcMock).toHaveBeenCalledWith("office_get_belehrung_employee", {
      p_applicant_id: APPLICANT_ID,
      p_office_branch: "Mannheim",
    });
  });

  test("P0002 (unknown, other branch or not exported) is null → 404; any other error throws", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0002" } });
    await expect(getOfficeBelehrungEmployee(APPLICANT_ID, "Mannheim")).resolves.toBeNull();

    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(getOfficeBelehrungEmployee(APPLICANT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load Belehrungen employee",
    );
  });
});
