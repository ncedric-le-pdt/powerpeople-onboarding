import { beforeEach, describe, expect, test, vi } from "vitest";
import { getOfficeApplicantNavigation } from "@/lib/office/applicant-navigation-service";
import { parseApplicantListParams, type ApplicantListParams } from "@/lib/office/applicant-list-params";

// Pure unit test — both RPCs are mocked (same module-boundary mocks as
// applicants-list-service.test.ts). The office_list_applicants fake
// below applies the branch and workflow-status filters and pagination
// the real RPC applies, so these tests exercise the resolver's own
// paging/boundary logic against a list that behaves like the real one.
const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/office/operational-outcome-service", () => ({
  loadOperationalStates: async () => new Map(),
  operationalStateOrDefault: () => ({
    outcome: "active",
    decidedAt: null,
    canMarkNichtAngetreten: false,
    canMarkManuellErledigt: false,
  }),
}));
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

type FakeApplicant = { id: string; branch: string; workflowStatus: string | null };

function id(n: number): string {
  return `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
}

let applicants: FakeApplicant[] = [];

function fakeListApplicants(args: {
  p_office_branch: string;
  p_workflow_status: string[] | null;
  p_page: number;
  p_page_size: number;
}) {
  const filtered = applicants.filter(
    (a) =>
      a.branch === args.p_office_branch &&
      (args.p_workflow_status === null || (a.workflowStatus !== null && args.p_workflow_status.includes(a.workflowStatus))),
  );
  const start = (args.p_page - 1) * args.p_page_size;
  const items = filtered.slice(start, start + args.p_page_size).map((a) => ({
    applicant_id: a.id,
    first_name: null,
    last_name: null,
    email: `${a.id}@example.invalid`,
    status: "submitted",
    current_step: 1,
    current_status: null,
    last_activity_at: null,
    created_at: "2026-01-01T00:00:00Z",
    workflow_status: a.workflowStatus,
  }));
  return { data: [{ items, total_count: filtered.length }], error: null };
}

function dashboardRow() {
  const entry = (applicantId: string) => ({
    applicant_id: applicantId,
    first_name: null,
    last_name: null,
    submitted_at: "2026-01-01T00:00:00Z",
    export_ready_at: "2026-01-01T00:00:00Z",
    exported_at: "2026-01-01T00:00:00Z",
    workflow_status: "new",
  });
  return {
    data: [
      {
        count_new: 0,
        count_missing_info_requested: 0,
        count_supplied: 0,
        count_export_ready: 0,
        export_ready_applicants: [entry(id(900))],
        exported_applicants: [],
      },
    ],
    error: null,
  };
}

const DEFAULT_LIST = parseApplicantListParams({});

function listContext(list: ApplicantListParams, position: number) {
  return { source: "list" as const, list, position };
}

function applicantIdOf(href: string | null): string | null {
  return href ? new URL(href, "http://localhost").pathname.split("/").pop()! : null;
}

function paramsOf(href: string | null): Record<string, string> {
  return href ? Object.fromEntries(new URL(href, "http://localhost").searchParams) : {};
}

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockImplementation(async (fn: string, args: never) =>
    fn === "office_list_applicants" ? fakeListApplicants(args) : { data: null, error: { code: "UNEXPECTED" } },
  );
  applicants = [];
});

describe("getOfficeApplicantNavigation — Bewerber:innen list", () => {
  beforeEach(() => {
    applicants = [1, 2, 3, 4, 5].map((n) => ({ id: id(n), branch: "Mannheim", workflowStatus: "new" }));
  });

  test("a middle applicant links to its neighbors in list order, keeping the list context", async () => {
    const nav = await getOfficeApplicantNavigation(id(3), "Mannheim", listContext(DEFAULT_LIST, 2));

    expect(applicantIdOf(nav.previousHref)).toBe(id(2));
    expect(applicantIdOf(nav.nextHref)).toBe(id(4));
    expect(paramsOf(nav.previousHref)).toEqual({ from: "list", pos: "1" });
    expect(paramsOf(nav.nextHref)).toEqual({ from: "list", pos: "3" });
    expect(nav.position).toBe(3);
    expect(nav.totalCount).toBe(5);
  });

  test("the first applicant has no Previous", async () => {
    const nav = await getOfficeApplicantNavigation(id(1), "Mannheim", listContext(DEFAULT_LIST, 0));

    expect(nav.previousHref).toBeNull();
    expect(applicantIdOf(nav.nextHref)).toBe(id(2));
    expect(nav.position).toBe(1);
  });

  test("the last applicant has no Next", async () => {
    const nav = await getOfficeApplicantNavigation(id(5), "Mannheim", listContext(DEFAULT_LIST, 4));

    expect(applicantIdOf(nav.previousHref)).toBe(id(4));
    expect(nav.nextHref).toBeNull();
    expect(nav.position).toBe(5);
  });

  test("the only applicant in a list has neither Previous nor Next", async () => {
    applicants = [{ id: id(1), branch: "Mannheim", workflowStatus: "new" }];
    const nav = await getOfficeApplicantNavigation(id(1), "Mannheim", listContext(DEFAULT_LIST, 0));

    expect(nav).toEqual({ previousHref: null, nextHref: null, position: 1, totalCount: 1 });
  });

  test("the real position wins over a stale position hint", async () => {
    const nav = await getOfficeApplicantNavigation(id(3), "Mannheim", listContext(DEFAULT_LIST, 0));

    expect(applicantIdOf(nav.previousHref)).toBe(id(2));
    expect(applicantIdOf(nav.nextHref)).toBe(id(4));
  });

  test("an applicant that has left the list (e.g. status changed) continues from where it was", async () => {
    applicants = applicants.filter((a) => a.id !== id(3));
    const nav = await getOfficeApplicantNavigation(id(3), "Mannheim", listContext(DEFAULT_LIST, 2));

    expect(applicantIdOf(nav.previousHref)).toBe(id(2));
    expect(applicantIdOf(nav.nextHref)).toBe(id(4));
    expect(nav.position).toBeNull();
  });

  test("crosses page boundaries: Next from a page's last row opens page 2's first row", async () => {
    applicants = Array.from({ length: 30 }, (_, i) => ({ id: id(i + 1), branch: "Mannheim", workflowStatus: "new" }));
    const nav = await getOfficeApplicantNavigation(id(25), "Mannheim", listContext(DEFAULT_LIST, 24));

    expect(applicantIdOf(nav.nextHref)).toBe(id(26));
    expect(paramsOf(nav.nextHref)).toEqual({ from: "list", pos: "0", page: "2" });
    expect(applicantIdOf(nav.previousHref)).toBe(id(24));
    expect(paramsOf(nav.previousHref)).toEqual({ from: "list", pos: "23" });
    expect(nav.position).toBe(25);
  });

  test("crosses page boundaries: Previous from page 2's first row opens page 1's last row", async () => {
    applicants = Array.from({ length: 30 }, (_, i) => ({ id: id(i + 1), branch: "Mannheim", workflowStatus: "new" }));
    const nav = await getOfficeApplicantNavigation(id(26), "Mannheim", listContext({ ...DEFAULT_LIST, page: 2 }, 0));

    expect(applicantIdOf(nav.previousHref)).toBe(id(25));
    expect(paramsOf(nav.previousHref)).toEqual({ from: "list", pos: "24" });
    expect(applicantIdOf(nav.nextHref)).toBe(id(27));
    expect(nav.position).toBe(26);
  });
});

describe("getOfficeApplicantNavigation — filtered/status list (Neu)", () => {
  test("walks only the applicants in the filtered list and passes the filter to the RPC", async () => {
    applicants = [
      { id: id(1), branch: "Mannheim", workflowStatus: "new" },
      { id: id(2), branch: "Mannheim", workflowStatus: "export_ready" },
      { id: id(3), branch: "Mannheim", workflowStatus: "new" },
      { id: id(4), branch: "Mannheim", workflowStatus: "supplied" },
      { id: id(5), branch: "Mannheim", workflowStatus: "new" },
    ];
    const list = parseApplicantListParams({ workflowStatus: "new", sort: "name", dir: "asc" });
    const nav = await getOfficeApplicantNavigation(id(3), "Mannheim", listContext(list, 1));

    expect(applicantIdOf(nav.previousHref)).toBe(id(1));
    expect(applicantIdOf(nav.nextHref)).toBe(id(5));
    expect(paramsOf(nav.nextHref)).toEqual({ from: "list", pos: "2", workflowStatus: "new", sort: "name", dir: "asc" });
    expect(nav.totalCount).toBe(3);
    expect(rpcMock).toHaveBeenCalledWith(
      "office_list_applicants",
      expect.objectContaining({ p_workflow_status: ["new"], p_sort_by: "name", p_sort_dir: "asc", p_page_size: 25 }),
    );
  });
  test("TASK3: from the Verlauf (history) view the RPC is queried with the history view; otherwise active", async () => {
    applicants = [{ id: id(1), branch: "Mannheim", workflowStatus: "new" }];
    await getOfficeApplicantNavigation(id(1), "Mannheim", listContext(parseApplicantListParams({ ansicht: "verlauf" }), 0));
    expect(rpcMock).toHaveBeenCalledWith("office_list_applicants", expect.objectContaining({ p_operational_view: "history" }));
    rpcMock.mockClear();
    await getOfficeApplicantNavigation(id(1), "Mannheim", listContext(DEFAULT_LIST, 0));
    expect(rpcMock).toHaveBeenCalledWith("office_list_applicants", expect.objectContaining({ p_operational_view: "active" }));
  });
});

describe("getOfficeApplicantNavigation — branch scope", () => {
  test("never links to an applicant of another branch, and always queries with the session's branch", async () => {
    applicants = [
      { id: id(1), branch: "Mannheim", workflowStatus: "new" },
      { id: id(2), branch: "Hannover", workflowStatus: "new" },
      { id: id(3), branch: "Mannheim", workflowStatus: "new" },
      { id: id(4), branch: "Hannover", workflowStatus: "new" },
    ];
    const nav = await getOfficeApplicantNavigation(id(3), "Mannheim", listContext(DEFAULT_LIST, 1));

    expect(applicantIdOf(nav.previousHref)).toBe(id(1));
    expect(nav.nextHref).toBeNull();
    expect(nav.totalCount).toBe(2);
    for (const call of rpcMock.mock.calls) {
      expect(call[1]).toMatchObject({ p_office_branch: "Mannheim" });
    }
  });
});

describe("getOfficeApplicantNavigation — dashboard sections", () => {
  test("walks the Neu eingereicht section: only status-new applicants of the branch, in list order", async () => {
    applicants = [
      { id: id(7), branch: "Mannheim", workflowStatus: "new" },
      { id: id(5), branch: "Mannheim", workflowStatus: "exported" },
      { id: id(8), branch: "Mannheim", workflowStatus: "new" },
      { id: id(6), branch: "Hannover", workflowStatus: "new" },
      { id: id(9), branch: "Mannheim", workflowStatus: "new" },
    ];

    const nav = await getOfficeApplicantNavigation(id(8), "Mannheim", { source: "dashboard-new", position: 1 });

    expect(nav.previousHref).toBe(`/office/applicants/${id(7)}?from=dashboard-new&pos=0`);
    expect(nav.nextHref).toBe(`/office/applicants/${id(9)}?from=dashboard-new&pos=2`);
    expect(nav.position).toBe(2);
    expect(nav.totalCount).toBe(3);
    expect(rpcMock).toHaveBeenCalledWith(
      "office_list_applicants",
      expect.objectContaining({ p_workflow_status: ["new"], p_office_branch: "Mannheim" }),
    );
  });

  test("first and last entries of a section have no Previous / Next", async () => {
    applicants = [
      { id: id(7), branch: "Mannheim", workflowStatus: "new" },
      { id: id(8), branch: "Mannheim", workflowStatus: "new" },
    ];

    const first = await getOfficeApplicantNavigation(id(7), "Mannheim", { source: "dashboard-new", position: 0 });
    const last = await getOfficeApplicantNavigation(id(8), "Mannheim", { source: "dashboard-new", position: 1 });

    expect(first.previousHref).toBeNull();
    expect(last.nextHref).toBeNull();
  });

  test("each section walks its own list only", async () => {
    rpcMock.mockImplementation(async () => dashboardRow());

    const nav = await getOfficeApplicantNavigation(id(900), "Mannheim", { source: "dashboard-export-ready", position: 0 });

    expect(nav).toEqual({ previousHref: null, nextHref: null, position: 1, totalCount: 1 });
  });

  test("a position hint beyond the section yields no neighbors", async () => {
    applicants = [7, 8].map((n) => ({ id: id(n), branch: "Mannheim", workflowStatus: "new" }));

    const nav = await getOfficeApplicantNavigation(id(1), "Mannheim", { source: "dashboard-new", position: 50 });

    expect(nav.previousHref).toBeNull();
    expect(nav.nextHref).toBeNull();
  });
});

describe("getOfficeApplicantNavigation — back-link-only contexts", () => {
  test("the Aktualisierung page context has no Previous/Next to resolve", async () => {
    await expect(
      getOfficeApplicantNavigation(id(1), "Mannheim", { source: "updates", page: 1 }),
    ).rejects.toThrow();
  });
});

describe("getOfficeApplicantNavigation — failures", () => {
  test("an RPC failure is thrown, never turned into an empty navigation", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "XX000" } });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(getOfficeApplicantNavigation(id(1), "Mannheim", listContext(DEFAULT_LIST, 0))).rejects.toThrow();
  });
});
