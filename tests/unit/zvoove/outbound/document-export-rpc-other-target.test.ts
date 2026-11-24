import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const { fromMock } = vi.hoisted(() => ({ fromMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: fromMock, rpc: vi.fn() }) }));

import { hasExportEvidenceOnAnotherTarget } from "@/lib/zvoove/outbound/document-export-rpc";

const INPUT = { applicantId: "app-1", resolvedResourceType: "employee" as const, resolvedResourceId: "100007205" };

type Result = { data: unknown; error: { code: string } | null };
/** One fake per table; each builder records its filters and resolves at `.limit()`. */
function tables(attempts: Result, exportRows: Result) {
  const calls: Record<string, { select?: string; eq: [string, unknown][]; not: unknown[] }> = {};
  fromMock.mockImplementation((table: string) => {
    const record = (calls[table] = { eq: [], not: [] } as (typeof calls)[string]);
    const builder: Record<string, unknown> = {};
    builder.select = (columns: string) => {
      record.select = columns;
      return builder;
    };
    builder.eq = (column: string, value: unknown) => {
      record.eq.push([column, value]);
      return builder;
    };
    builder.not = (...args: unknown[]) => {
      record.not.push(args);
      return builder;
    };
    builder.limit = () => Promise.resolve(table === "applicant_zvoove_export_attempts" ? attempts : exportRows);
    return builder;
  });
  return calls;
}

const attempt = (type: string | null, id: string | null) => ({ resolved_resource_type: type, resolved_zvoove_resource_id: id });
const exp = (type: string | null, id: string | null) => ({ resolved_resource_type: type, resolved_resource_id: id });
const ok = (data: unknown): Result => ({ data, error: null });

beforeEach(() => {
  fromMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("hasExportEvidenceOnAnotherTarget — identifies an applicant exported to a different zvoove target", () => {
  test("no earlier rows at all (a new applicant): false", async () => {
    tables(ok([]), ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(false);
  });

  test("only rows on the current target: false", async () => {
    tables(ok([attempt("employee", "100007205"), attempt("employee", "100007205")]), ok([exp("employee", "100007205")]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(false);
  });

  test("an earlier attempt on the candidate record (the conversion case, Milli's shape): true", async () => {
    tables(ok([attempt("candidate", "100007205"), attempt("employee", "100007205")]), ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
  });

  test("a document export on the candidate record is enough even if no attempt row says so: true", async () => {
    tables(ok([attempt("employee", "100007205")]), ok([exp("candidate", "100007205")]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
  });

  test("the same type under another resource id (a re-link to another record): true", async () => {
    tables(ok([attempt("employee", "100009999")]), ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
  });

  test("a same-type row with no recorded id cannot be proven to be this target: true", async () => {
    tables(ok([attempt("employee", null)]), ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
  });

  test("an attempt that never resolved a target (type null) says nothing", async () => {
    tables(ok([attempt(null, null)]), ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(false);
  });

  test("both tables are read for exactly this applicant", async () => {
    const calls = tables(ok([]), ok([]));
    await hasExportEvidenceOnAnotherTarget(INPUT);

    expect(calls.applicant_zvoove_export_attempts.eq).toEqual([["applicant_id", "app-1"]]);
    expect(calls.applicant_zvoove_document_exports.eq).toEqual([["applicant_zvoove_export_attempts.applicant_id", "app-1"]]);
  });

  test("a read error on either table fails CLOSED (the guard then runs and an unreadable list blocks the upload)", async () => {
    tables({ data: null, error: { code: "XX000" } }, ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
    tables(ok([]), { data: null, error: { code: "XX000" } });
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
  });

  test("a result as large as the read limit proves nothing and fails closed", async () => {
    tables(ok(Array.from({ length: 1000 }, () => attempt("employee", "100007205"))), ok([]));
    expect(await hasExportEvidenceOnAnotherTarget(INPUT)).toBe(true);
  });
});
