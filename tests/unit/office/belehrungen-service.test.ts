import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeBelehrungEmployee,
  getOfficeBelehrungenCounts,
  listAutomaticInvitationExceptions,
  listOfficeBelehrungInvitations,
  listOfficeBelehrungOshProblems,
  listOfficeBelehrungWaiting,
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
      data: [
        {
          count_exportiert: "12", count_geschickt: 3, count_noch_offen: 0, count_abgegeben: "7",
          count_einladungen: "20", count_wartet_auf_mitarbeiter: 1, count_osh_fehler: "2",
        },
      ],
      error: null,
    });

    await expect(getOfficeBelehrungenCounts("Mannheim")).resolves.toEqual({
      counts: { exportiert: 12, geschickt: 3, noch_offen: 0, abgegeben: 7 },
      monitor: { einladungen: 20, wartet_auf_mitarbeiter: 1, osh_fehler: 2 },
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
              is_historical: true,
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
    expect(result.items[0]).toMatchObject({ applicantId: APPLICANT_ID, personalnummer: "100234", firstName: "Erika", isHistorical: true });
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

describe("listAutomaticInvitationExceptions", () => {
  test("maps the closed reasons, scopes the RPC to user and branch, and drops an unknown reason", async () => {
    rpcMock.mockResolvedValue({
      data: [
        { applicant_id: APPLICANT_ID, first_name: "Erika", last_name: "Muster", reason: "invalid_email", failed_attempts: 0, first_export_at: "2026-11-20T10:00:00Z" },
        { applicant_id: "2", first_name: null, last_name: null, reason: "something_new", failed_attempts: 0, first_export_at: "2026-11-20T10:00:00Z" },
      ],
      error: null,
    });
    const result = await listAutomaticInvitationExceptions("user-1", "Mannheim");
    expect(rpcMock).toHaveBeenCalledWith("office_list_belehrung_automatic_exceptions", {
      p_office_user_id: "user-1",
      p_office_branch: "Mannheim",
    });
    expect(result).toEqual([
      { applicantId: APPLICANT_ID, firstName: "Erika", lastName: "Muster", reason: "invalid_email", failedAttempts: 0, firstExportAt: "2026-11-20T10:00:00Z" },
    ]);
  });

  test("throws on an RPC error or malformed response: a failed load is never a quiet empty list", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(listAutomaticInvitationExceptions("user-1", "Mannheim")).rejects.toThrow("Failed to list automatic Belehrung exceptions");
    rpcMock.mockResolvedValue({ data: { not: "an array" }, error: null });
    await expect(listAutomaticInvitationExceptions("user-1", "Mannheim")).rejects.toThrow("Failed to list automatic Belehrung exceptions");
  });
});

describe("Office monitoring tab loaders", () => {
  test.each([
    ["einladungen", listOfficeBelehrungInvitations],
    ["wartet_auf_mitarbeiter", listOfficeBelehrungWaiting],
    ["osh_fehler", listOfficeBelehrungOshProblems],
  ] as const)("%s: scoped to branch, view and page; ok and explicit error state", async (view, load) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rpcMock.mockResolvedValue({ data: [{ items: [], total_count: "0" }], error: null });
    await expect(load("Mannheim", 4)).resolves.toEqual({ status: "ok", result: { items: [], totalCount: 0, page: 4, pageSize: 25 } });
    expect(rpcMock).toHaveBeenCalledWith("office_list_belehrungen", {
      p_view: view, p_page: 4, p_page_size: 25, p_office_branch: "Mannheim",
    });

    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    await expect(load("Mannheim", 1)).resolves.toEqual({ status: "error" });
    rpcMock.mockResolvedValue({ data: [], error: null });
    await expect(load("Mannheim", 1)).resolves.toEqual({ status: "error" });
  });
});
