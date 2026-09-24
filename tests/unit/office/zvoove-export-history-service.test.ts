import { beforeEach, describe, expect, test, vi } from "vitest";
import { getOfficeApplicantZvooveExportHistory } from "@/lib/office/zvoove-export-history-service";

// Pure unit test — every Supabase call is mocked. "server-only" is
// neutralized the same way every other server-only unit test in this
// project already does (see tests/unit/office/applicant-detail-service.test.ts).
vi.mock("server-only", () => ({}));

const { fromMock } = vi.hoisted(() => ({ fromMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: fromMock }),
}));

const APPLICANT_ID = "11111111-1111-1111-1111-111111111111";

/**
 * A minimal Supabase query-builder stand-in: every chain method
 * (select/eq/in/order) returns the same object, so any call order this
 * service actually uses resolves correctly; `.maybeSingle()` and the
 * object's own `.then` both resolve to the same fixed `{data, error}`
 * result, since the real supabase-js builder is awaitable at any point
 * in the chain, not only after a named terminal method.
 */
function queryResult(result: { data: unknown; error: { code?: string } | null }) {
  const builder = {
    select: () => builder,
    eq: () => builder,
    in: () => builder,
    order: () => builder,
    maybeSingle: () => Promise.resolve(result),
    then: (resolve: (value: typeof result) => void) => Promise.resolve(result).then(resolve),
  };
  return builder;
}

type Tables = {
  applicant_profiles: { data: unknown; error: { code?: string } | null };
  applicant_zvoove_export_attempts: { data: unknown; error: { code?: string } | null };
  applicant_zvoove_document_exports: { data: unknown; error: { code?: string } | null };
  applicant_documents: { data: unknown; error: { code?: string } | null };
};

function mockTables(tables: Partial<Tables>) {
  fromMock.mockImplementation((table: keyof Tables) => {
    const result = tables[table];
    if (!result) {
      throw new Error(`unexpected table: ${table}`);
    }
    return queryResult(result);
  });
}

const IN_BRANCH = { data: { branch: "Mannheim" }, error: null };

beforeEach(() => {
  fromMock.mockReset();
});

describe("getOfficeApplicantZvooveExportHistory", () => {
  test("a branch mismatch is rejected before any Zvoove table is read", async () => {
    mockTables({
      applicant_profiles: { data: { branch: "Hannover" }, error: null },
    });

    await expect(getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office Zvoove export history",
    );
    expect(fromMock).not.toHaveBeenCalledWith("applicant_zvoove_export_attempts");
  });

  test("no stored applicant_profiles row is also rejected before any Zvoove table is read", async () => {
    mockTables({
      applicant_profiles: { data: null, error: null },
    });

    await expect(getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow();
    expect(fromMock).not.toHaveBeenCalledWith("applicant_zvoove_export_attempts");
  });

  test("an applicant with no export attempts returns an empty array, not an error", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: { data: [], error: null },
    });

    const result = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");
    expect(result).toEqual([]);
  });

  test("maps attempts and their document exports, resolving document_type to its German label", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [
          {
            id: "att-1",
            created_at: "2026-09-22T07:26:47Z",
            status: "success",
            personalnummer: "100007136",
            error_code: null,
          },
        ],
        error: null,
      },
      applicant_zvoove_document_exports: {
        data: [
          {
            id: "doc-exp-1",
            export_attempt_id: "att-1",
            applicant_document_id: "doc-1",
            document_route: "GB",
            status: "success",
            error_code: null,
            error_http_status: null,
            created_at: "2026-09-22T07:26:31Z",
          },
        ],
        error: null,
      },
      applicant_documents: {
        data: [{ id: "doc-1", document_type: "infection_protection_instruction" }],
        error: null,
      },
    });

    const result = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");

    expect(result).toEqual([
      {
        attemptId: "att-1",
        createdAt: "2026-09-22T07:26:47Z",
        status: "success",
        personalnummer: "100007136",
        errorCode: null,
        documents: [
          {
            documentExportId: "doc-exp-1",
            documentTypeLabel: "Infektionsschutzbelehrung",
            route: "GB",
            status: "success",
            errorCode: null,
            errorHttpStatus: null,
            createdAt: "2026-09-22T07:26:31Z",
          },
        ],
      },
    ]);
    // Never exposes the raw applicant_document_id, resolved resource
    // ids, or any Zvoove contact/kontakt id — only what this function's
    // own return type declares.
    expect(result[0]).not.toHaveProperty("applicant_document_id");
  });

  test("an attempt with no matching document exports still returns an empty documents array", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [
          {
            id: "att-1",
            created_at: "2026-09-23T00:00:00Z",
            status: "already_current",
            personalnummer: "100007136",
            error_code: null,
          },
        ],
        error: null,
      },
      applicant_zvoove_document_exports: { data: [], error: null },
    });

    const result = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");
    expect(result[0].documents).toEqual([]);
  });

  test("an unknown document_type falls back to the raw value rather than throwing", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [{ id: "att-1", created_at: "2026-09-22T00:00:00Z", status: "failed", personalnummer: "100007136", error_code: "unexpected_status" }],
        error: null,
      },
      applicant_zvoove_document_exports: {
        data: [
          {
            id: "doc-exp-1",
            export_attempt_id: "att-1",
            applicant_document_id: "doc-1",
            document_route: "PA",
            status: "reconciliation_required",
            error_code: "unexpected_status",
            error_http_status: 400,
            created_at: "2026-09-22T00:00:00Z",
          },
        ],
        error: null,
      },
      applicant_documents: { data: [{ id: "doc-1", document_type: "some_future_type" }], error: null },
    });

    const result = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");
    expect(result[0].documents[0].documentTypeLabel).toBe("some_future_type");
    expect(result[0].documents[0].errorHttpStatus).toBe(400);
  });

  test("an RPC-level error throws a generic error, never raw backend detail", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: { data: null, error: { code: "UNKNOWN" } },
    });

    await expect(getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office Zvoove export history",
    );
  });
});
