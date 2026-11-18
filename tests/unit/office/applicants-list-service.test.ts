import { beforeEach, describe, expect, test, vi } from "vitest";
import { listOfficeApplicants } from "@/lib/office/applicants-list-service";

// This is a pure unit test — the RPC call itself is mocked, never real.
// It must never load real Supabase credentials: "server-only" is
// neutralized only because the real package (node_modules/server-only)
// throws unconditionally on import outside a Next.js server-bundle
// context, which would otherwise make this file impossible to import
// under plain Node/Vitest at all — it does not relax any actual
// server/client boundary. "@/lib/supabase/admin" is mocked (same
// module-boundary-mock convention as tests/components/office-login-form.test.tsx's
// "@/app/office/login/actions" mock) so createAdminClient() never reads
// process.env.NEXT_PUBLIC_SUPABASE_URL/SUPABASE_SECRET_KEY (the app's
// real project credentials, present in .env.local) or opens any real
// network connection; every scenario below is driven entirely by
// `rpcMock`'s own return value. vi.mock calls are hoisted above the
// static import above by Vitest, so the mocked modules are already in
// place before listOfficeApplicants's own module body runs.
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

describe("listOfficeApplicants", () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  test("a successful empty result resolves normally — never throws", async () => {
    rpcMock.mockResolvedValue({
      data: [{ items: [], total_count: 0 }],
      error: null,
    });

    const result = await listOfficeApplicants("Mannheim", { search: "nothing-matches" });

    expect(result).toEqual({ items: [], totalCount: 0, page: 1, pageSize: 25 });
  });

  test("a successful populated result maps snake_case RPC fields to the camelCase contract", async () => {
    rpcMock.mockResolvedValue({
      data: [
        {
          items: [
            {
              applicant_id: "11111111-1111-1111-1111-111111111111",
              first_name: "Anna",
              last_name: "Muster",
              email: "anna@example.invalid",
              status: "in_progress",
              current_step: 3,
              current_status: "employed",
              last_activity_at: "2026-08-01T00:00:00Z",
              created_at: "2026-07-01T00:00:00Z",
            },
          ],
          total_count: 1,
        },
      ],
      error: null,
    });

    const result = await listOfficeApplicants("Mannheim", { page: 2, pageSize: 10 });

    expect(result).toEqual({
      items: [
        {
          applicantId: "11111111-1111-1111-1111-111111111111",
          firstName: "Anna",
          lastName: "Muster",
          email: "anna@example.invalid",
          status: "in_progress",
          currentStep: 3,
          currentStatus: "employed",
          lastActivityAt: "2026-08-01T00:00:00Z",
          createdAt: "2026-07-01T00:00:00Z",
          notAttended: false,
          canMarkNotAttended: false,
          operationalOutcome: "active",
          canMarkNichtAngetreten: false,
          canMarkManuellErledigt: false,
        },
      ],
      totalCount: 1,
      page: 2,
      pageSize: 10,
    });
  });

  test("total_count arriving as a string (Postgres bigint over PostgREST) is coerced to a number", async () => {
    rpcMock.mockResolvedValue({
      data: [{ items: [], total_count: "42" }],
      error: null,
    });

    const result = await listOfficeApplicants("Mannheim", {});

    expect(result.totalCount).toBe(42);
    expect(typeof result.totalCount).toBe("number");
  });

  test("an RPC error throws a generic Error and never leaks the raw Supabase error detail", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { code: "P0004", message: "page_size must be between 1 and 100 — internal detail" },
    });

    await expect(listOfficeApplicants("Mannheim", { pageSize: 0 })).rejects.toThrow();

    let thrown: unknown;
    try {
      await listOfficeApplicants("Mannheim", { pageSize: 0 });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain("internal detail");
    expect((thrown as Error).message).not.toContain("P0004");
  });

  test("a malformed response (missing the guaranteed single row) also throws, never silently becomes an empty result", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await expect(listOfficeApplicants("Mannheim", {})).rejects.toThrow();
  });

  test("a response row missing items/total_count also throws", async () => {
    rpcMock.mockResolvedValue({ data: [{ items: [] }], error: null });

    await expect(listOfficeApplicants("Mannheim", {})).rejects.toThrow();
  });
});
