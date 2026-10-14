import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  getOfficeApplicantZvooveExportHistory,
  getOfficeZvooveExportAttemptDetails,
} from "@/lib/office/zvoove-export-history-service";

// Pure unit test — every Supabase call is mocked. "server-only" is
// neutralized the same way every other server-only unit test in this
// project already does (see tests/unit/office/applicant-detail-service.test.ts).
vi.mock("server-only", () => ({}));

const { fromMock, rpcMock } = vi.hoisted(() => ({ fromMock: vi.fn(), rpcMock: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({ from: fromMock, rpc: rpcMock }),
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
  applicant_zvoove_document_export_sources: { data: unknown; error: { code?: string } | null };
  applicant_documents: { data: unknown; error: { code?: string } | null };
  office_users: { data: unknown; error: { code?: string } | null };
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
  rpcMock.mockReset();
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

  test("a permit document's front/back side is part of its label in the history", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [
          {
            id: "att-1",
            applicant_id: APPLICANT_ID,
            created_at: "2026-10-12T12:24:48Z",
            resolved_at: "2026-10-12T12:25:07Z",
            status: "partial_success",
            scope: "full",
            personalnummer: "100007136",
            error_code: null,
            attempted_fields: [],
            initiated_by: null,
          },
        ],
        error: null,
      },
      applicant_zvoove_document_exports: {
        data: [
          { id: "e1", export_attempt_id: "att-1", applicant_document_id: "d-front", document_route: "AE", status: "success", error_code: null, error_http_status: null, created_at: "2026-10-12T12:25:05Z" },
          { id: "e2", export_attempt_id: "att-1", applicant_document_id: "d-back", document_route: "AE", status: "reconciliation_required", error_code: "server_error", error_http_status: 500, created_at: "2026-10-12T12:25:06Z" },
          { id: "e3", export_attempt_id: "att-1", applicant_document_id: "d-old", document_route: "AE", status: "success", error_code: null, error_http_status: null, created_at: "2026-10-12T12:25:07Z" },
        ],
        error: null,
      },
      applicant_documents: {
        data: [
          { id: "d-front", document_type: "residence_permit", side: "front" },
          { id: "d-back", document_type: "residence_permit", side: "back" },
          { id: "d-old", document_type: "residence_permit", side: null },
        ],
        error: null,
      },
      office_users: { data: [], error: null },
    });

    const [attempt] = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");

    expect(attempt.documents.map((d) => d.documentTypeLabel)).toEqual([
      "Aufenthaltstitel – Vorseite",
      "Aufenthaltstitel – Rückseite",
      "Aufenthaltstitel",
    ]);
  });

  test("one combined Vorseite + Rückseite export is labelled as the pair, once", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [
          {
            id: "att-1",
            applicant_id: APPLICANT_ID,
            created_at: "2026-10-12T12:24:48Z",
            resolved_at: "2026-10-12T12:25:07Z",
            status: "success",
            scope: "documents_only",
            personalnummer: "100007136",
            error_code: null,
            attempted_fields: [],
            initiated_by: null,
          },
        ],
        error: null,
      },
      applicant_zvoove_document_exports: {
        data: [
          {
            id: "e1",
            export_attempt_id: "att-1",
            applicant_document_id: "d-front",
            sha256_checksum: "k".repeat(64),
            resolved_resource_type: "candidate",
            resolved_resource_id: "100007136",
            document_route: "AE",
            status: "success",
            error_code: null,
            error_http_status: null,
            created_at: "2026-10-12T12:25:05Z",
          },
        ],
        error: null,
      },
      applicant_zvoove_document_export_sources: {
        data: [
          { anchor_document_id: "d-front", combined_checksum: "k".repeat(64), resolved_resource_type: "candidate", resolved_resource_id: "100007136", document_route: "AE" },
        ],
        error: null,
      },
      applicant_documents: { data: [{ id: "d-front", document_type: "residence_permit", side: "front" }], error: null },
      office_users: { data: [], error: null },
    });

    const [attempt] = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");

    expect(attempt.documents.map((d) => d.documentTypeLabel)).toEqual(["Aufenthaltstitel – Vorseite + Rückseite"]);
  });

  test("maps attempts and their document exports, resolving document_type to its German label", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [
          {
            id: "att-1",
            applicant_id: APPLICANT_ID,
            created_at: "2026-09-22T07:26:47Z",
            resolved_at: "2026-09-22T07:26:49Z",
            status: "success",
            scope: "documents_only",
            personalnummer: "100007136",
            error_code: null,
            attempted_fields: ["birthDate", "gender"],
            initiated_by: "user-1",
          },
        ],
        error: null,
      },
      office_users: { data: [{ id: "user-1", full_name: "Sabine Büro" }], error: null },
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
        resolvedAt: "2026-09-22T07:26:49Z",
        status: "success",
        scope: "documents_only",
        personalnummer: "100007136",
        errorCode: null,
        attemptedFields: ["birthDate", "gender"],
        actorName: "Sabine Büro",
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
    // The actor's user id is only used to resolve the name — never returned.
    expect(JSON.stringify(result)).not.toContain("user-1");
  });

  test("an actor that no longer resolves to an Office user yields a null name, never the raw id", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [{ id: "att-1", applicant_id: APPLICANT_ID, created_at: "2026-09-22T00:00:00Z", resolved_at: null, status: "pending", personalnummer: "100007136", error_code: null, attempted_fields: [], initiated_by: "user-gone" }],
        error: null,
      },
      office_users: { data: [], error: null },
      applicant_zvoove_document_exports: { data: [], error: null },
    });

    const result = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");
    expect(result[0].actorName).toBeNull();
    expect(result[0].resolvedAt).toBeNull();
    expect(JSON.stringify(result)).not.toContain("user-gone");
  });

  test("attempts recorded before scope existed (no scope value) read as full", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [{ id: "att-1", applicant_id: APPLICANT_ID, created_at: "2026-09-22T00:00:00Z", resolved_at: null, status: "success", scope: null, personalnummer: "1", error_code: null, attempted_fields: [], initiated_by: null }],
        error: null,
      },
      applicant_zvoove_document_exports: { data: [], error: null },
    });

    const result = await getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim");
    expect(result[0].scope).toBe("full");
  });

  test("an office_users lookup failure throws the generic error, never a partial entry", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [{ id: "att-1", applicant_id: APPLICANT_ID, created_at: "2026-09-22T00:00:00Z", resolved_at: null, status: "success", personalnummer: "1", error_code: null, attempted_fields: [], initiated_by: "user-1" }],
        error: null,
      },
      applicant_zvoove_document_exports: { data: [], error: null },
      office_users: { data: null, error: { code: "UNKNOWN" } },
    });

    await expect(getOfficeApplicantZvooveExportHistory(APPLICANT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office Zvoove export history",
    );
  });

  test("an attempt with no matching document exports still returns an empty documents array", async () => {
    mockTables({
      applicant_profiles: IN_BRANCH,
      applicant_zvoove_export_attempts: {
        data: [
          {
            id: "att-1",
            applicant_id: APPLICANT_ID,
            created_at: "2026-09-23T00:00:00Z",
            resolved_at: null,
            status: "already_current",
            personalnummer: "100007136",
            error_code: null,
            attempted_fields: null,
            initiated_by: null,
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

describe("getOfficeZvooveExportAttemptDetails", () => {
  const ATTEMPT_ID = "aaaaaaaa-1111-1111-1111-111111111111";
  const RPC_ATTEMPT = {
    attempt_id: ATTEMPT_ID,
    created_at: "2026-09-28T08:00:00Z",
    resolved_at: "2026-09-28T08:00:05Z",
    status: "partial_success",
    scope: "documents_only",
    personalnummer: "100007164",
    error_code: null,
    attempted_fields: ["gender"],
    actor_name: "Sabine Büro",
    documents: [
      {
        document_export_id: "dddddddd-1111-1111-1111-111111111111",
        document_type: "infection_protection_instruction",
        document_route: "GB",
        status: "reconciliation_required",
        error_code: "unexpected_status",
        error_http_status: 400,
        created_at: "2026-09-28T08:00:03Z",
      },
    ],
  };

  test("reads through the branch-scoped RPC and maps to the shared entry shape", async () => {
    rpcMock.mockResolvedValue({ data: [{ attempt: RPC_ATTEMPT }], error: null });

    const entry = await getOfficeZvooveExportAttemptDetails(ATTEMPT_ID, "Mannheim");

    expect(rpcMock).toHaveBeenCalledWith("office_get_zvoove_export_attempt", {
      p_attempt_id: ATTEMPT_ID,
      p_office_branch: "Mannheim",
    });
    // Branch isolation lives in the RPC: the attempt itself is never read
    // from a table. The only direct reads are the display-only side labels
    // of document rows the RPC already returned (by their ids).
    expect(fromMock).not.toHaveBeenCalledWith("applicant_zvoove_export_attempts");
    for (const [table] of fromMock.mock.calls) {
      expect(["applicant_zvoove_document_exports", "applicant_documents"]).toContain(table);
    }
    expect(entry).toEqual({
      attemptId: ATTEMPT_ID,
      createdAt: "2026-09-28T08:00:00Z",
      resolvedAt: "2026-09-28T08:00:05Z",
      status: "partial_success",
      scope: "documents_only",
      personalnummer: "100007164",
      errorCode: null,
      attemptedFields: ["gender"],
      actorName: "Sabine Büro",
      documents: [
        {
          documentExportId: "dddddddd-1111-1111-1111-111111111111",
          documentTypeLabel: "Infektionsschutzbelehrung",
          route: "GB",
          status: "reconciliation_required",
          errorCode: "unexpected_status",
          errorHttpStatus: 400,
          createdAt: "2026-09-28T08:00:03Z",
        },
      ],
    });
  });

  test("null attempted_fields maps to an empty list", async () => {
    rpcMock.mockResolvedValue({ data: [{ attempt: { ...RPC_ATTEMPT, attempted_fields: null, documents: [] } }], error: null });

    const entry = await getOfficeZvooveExportAttemptDetails(ATTEMPT_ID, "Mannheim");
    expect(entry.attemptedFields).toEqual([]);
    expect(entry.documents).toEqual([]);
  });

  test("zero rows (nonexistent or another branch's attempt) throws the generic error", async () => {
    rpcMock.mockResolvedValue({ data: [], error: null });

    await expect(getOfficeZvooveExportAttemptDetails(ATTEMPT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office Zvoove export history",
    );
  });

  test("an RPC error throws the generic error, never raw backend detail", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "UNKNOWN", message: "internal detail" } });

    await expect(getOfficeZvooveExportAttemptDetails(ATTEMPT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office Zvoove export history",
    );
  });

  test.each([
    ["an unknown status", { ...RPC_ATTEMPT, status: "exploded" }],
    ["missing documents", { ...RPC_ATTEMPT, documents: null }],
  ])("an unexpected attempt shape (%s) throws the generic error", async (_label, attempt) => {
    rpcMock.mockResolvedValue({ data: [{ attempt }], error: null });

    await expect(getOfficeZvooveExportAttemptDetails(ATTEMPT_ID, "Mannheim")).rejects.toThrow(
      "Failed to load office Zvoove export history",
    );
  });
});
