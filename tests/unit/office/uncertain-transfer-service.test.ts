import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Result = { data: unknown; error: { code: string } | null };
const tables = vi.hoisted(() => ({ results: {} as Record<string, Result[]>, calls: [] as { table: string; filters: [string, unknown][] }[] }));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const call = { table, filters: [] as [string, unknown][] };
      tables.calls.push(call);
      const next = (): Result => (tables.results[table] ?? []).shift() ?? { data: [], error: null };
      const chain: Record<string, unknown> = {};
      for (const method of ["select", "eq", "in"]) {
        chain[method] = (column?: string, value?: unknown) => {
          if (method !== "select") call.filters.push([`${method}:${column}`, value]);
          return chain;
        };
      }
      chain.maybeSingle = () => Promise.resolve(next());
      chain.then = (resolve: (value: Result) => unknown) => Promise.resolve(next()).then(resolve);
      return chain;
    },
  }),
}));

import { getOfficeUncertainTransferTimes } from "@/lib/office/uncertain-transfer-service";

const APPLICANT = "11111111-1111-1111-1111-111111111111";
const CHECKSUM = "a".repeat(64);

function seed(overrides: Record<string, Result[]> = {}) {
  tables.results = {
    applicant_profiles: [{ data: { applicant_id: APPLICANT }, error: null }],
    zvoove_links: [{ data: { resource_type: "candidate", zvoove_resource_id: "K-1" }, error: null }],
    ...overrides,
  };
}

beforeEach(() => {
  tables.calls = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("getOfficeUncertainTransferTimes", () => {
  test("maps an uncertain single upload to its document", async () => {
    seed({
      applicant_zvoove_document_exports: [
        { data: [{ applicant_document_id: "doc-1", submission_receipt_id: null, sha256_checksum: CHECKSUM, created_at: "2026-10-16T10:00:00Z" }], error: null },
      ],
    });

    const times = await getOfficeUncertainTransferTimes(APPLICANT, "dresden" as never, null);

    expect(times?.documents).toEqual({ "doc-1": "2026-10-16T10:00:00Z" });
    expect(times?.receipt).toBeNull();
    expect(Number.isNaN(new Date(times!.serverNow).getTime())).toBe(false);
  });

  test("a combined front/back upload is reported for both source documents; the latest row wins", async () => {
    seed({
      applicant_zvoove_document_exports: [
        {
          data: [
            { applicant_document_id: "front", submission_receipt_id: null, sha256_checksum: CHECKSUM, created_at: "2026-10-16T10:00:00Z" },
            { applicant_document_id: "front", submission_receipt_id: null, sha256_checksum: "b".repeat(64), created_at: "2026-10-16T11:00:00Z" },
          ],
          error: null,
        },
      ],
      applicant_zvoove_document_export_sources: [
        {
          data: [
            { anchor_document_id: "front", combined_checksum: CHECKSUM, source_document_id: "front" },
            { anchor_document_id: "front", combined_checksum: CHECKSUM, source_document_id: "back" },
          ],
          error: null,
        },
      ],
    });

    const times = await getOfficeUncertainTransferTimes(APPLICANT, "dresden" as never, null);

    expect(times?.documents).toEqual({ front: "2026-10-16T11:00:00Z", back: "2026-10-16T10:00:00Z" });
  });

  test("reads the receipt's uncertain time and scopes it to the receipt and the current target", async () => {
    seed({
      applicant_zvoove_document_exports: [
        { data: [], error: null },
        { data: [{ created_at: "2026-10-16T09:00:00Z" }], error: null },
      ],
    });

    const times = await getOfficeUncertainTransferTimes(APPLICANT, "dresden" as never, "receipt-1");

    expect(times?.receipt).toBe("2026-10-16T09:00:00Z");
    const receiptQuery = tables.calls.filter((c) => c.table === "applicant_zvoove_document_exports")[1];
    expect(receiptQuery.filters).toEqual(
      expect.arrayContaining([
        ["eq:submission_receipt_id", "receipt-1"],
        ["eq:status", "reconciliation_required"],
        ["eq:resolved_resource_id", "K-1"],
      ]),
    );
  });

  test("the applicant must belong to the caller's branch, else nothing is read", async () => {
    seed({ applicant_profiles: [{ data: null, error: null }] });

    expect(await getOfficeUncertainTransferTimes(APPLICANT, "dresden" as never, null)).toBeNull();
    expect(tables.calls.map((c) => c.table)).toEqual(["applicant_profiles"]);
    expect(tables.calls[0].filters).toEqual(expect.arrayContaining([["eq:branch", "dresden"]]));
  });

  test("a read failure yields null (the UI then simply does not gate) and logs only the error code", async () => {
    seed({ applicant_zvoove_document_exports: [{ data: null, error: { code: "42501" } }] });

    expect(await getOfficeUncertainTransferTimes(APPLICANT, "dresden" as never, null)).toBeNull();
    expect(console.error).toHaveBeenCalledWith("Failed to load uncertain transfer times", { code: "42501" });
  });
});
