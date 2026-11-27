import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidPersonalData,
  verifyRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type ActivityItem = {
  kind: "zip" | "zvoove";
  entry_id: string;
  applicant_id: string;
  first_name: string | null;
  last_name: string | null;
  occurred_at: string;
  actor_name: string | null;
  generated_filename: string | null;
  export_version: number | null;
  status: string | null;
  error_code: string | null;
  personalnummer: string | null;
  attempted_fields: string[] | null;
  documents_total: number | null;
  documents_succeeded: number | null;
  documents_failed: number | null;
  documents_reconciliation_required: number | null;
};

type ActivityPage = { items: ActivityItem[]; total_count: number };

// The exact, closed set of keys every item may carry — anything else
// (claim token, checksum, Kontakt/contact ids, resolved resource
// type/id, generated_by/initiated_by user ids) must never appear.
const ALLOWED_ITEM_KEYS = [
  "kind",
  "entry_id",
  "applicant_id",
  "first_name",
  "last_name",
  "occurred_at",
  "actor_name",
  "generated_filename",
  "export_version",
  "status",
  "scope",
  "error_code",
  "personalnummer",
  "attempted_fields",
  "documents_total",
  "documents_succeeded",
  "documents_failed",
  "documents_reconciliation_required",
].sort();

const VALID_SHA256 = "b".repeat(64);

describe.skipIf(!hasIsolatedTestEnvironment)("office_list_export_activity", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let adminId: string;
  const adminEmail = generateSyntheticOfficeEmail();
  let officeUserFullName: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserFullName = `Export Activity Tester ${Date.now()}`;
    const officeUser = await ensureTestOfficeUser(client, {
      email: officeEmail,
      password: "Test-Password-1!",
      fullName: officeUserFullName,
    });
    officeUserId = officeUser.userId;
    adminId = (await ensureTestAdminUser(client, dbPool, { email: adminEmail, password: "Test-Password-1!" })).userId;
  });

  afterEach(async () => {
    // applicant_zvoove_document_exports' foreign keys are ON DELETE
    // RESTRICT (durable evidence) — clear this file's own rows first,
    // exactly as zvoove-document-export.test.ts does.
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [applicantIds],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, adminEmail);
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function exportReadyApplicant(branch: Branch = "Mannheim", actorId: string = officeUserId): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    if (branch !== "Mannheim") {
      expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch }));
    }
    await verifyRequiredDocumentsForTest(client, applicantId, actorId, tracker, branch);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: actorId,
        p_clarification_reason: null,
        p_office_branch: branch,
      }),
    );
    return { applicantId };
  }

  /** Mannheim only — office 100 is the only Zvoove office mapped in the test database. */
  async function exportReadyLinkedApplicant(): Promise<{ applicantId: string; pnr: string }> {
    const { applicantId } = await exportReadyApplicant("Mannheim");
    const pnr = `export-activity-${Date.now()}-${randomUUID()}`;
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: pnr,
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    return { applicantId, pnr };
  }

  async function recordZipExport(applicantId: string, filename: string, branch: Branch = "Mannheim", actorId: string = officeUserId) {
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: branch,
        p_applicant_id: applicantId,
        p_office_user_id: actorId,
        p_generated_filename: filename,
      }),
    );
  }

  async function acquireClaim(applicantId: string, actorId: string = officeUserId): Promise<string> {
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: actorId,
      }),
    ) as Array<Record<string, unknown>>;
    return claimed[0].export_claim_token as string;
  }

  async function recordDocument(claimToken: string, applicantId: string, status: "success" | "failed" | "reconciliation_required", route: string) {
    const { data: doc } = await client
      .from("applicant_documents")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction")
      .single();
    expectRpcSuccess(
      await client.rpc("zvoove_export_record_document_result", {
        p_claim_token: claimToken,
        p_applicant_id: applicantId,
        p_applicant_document_id: doc!.id,
        p_sha256_checksum: VALID_SHA256,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
        p_document_route: route,
        p_status: status,
        p_error_code: status === "success" ? null : "unexpected_status",
        p_error_http_status: status === "success" ? null : 400,
        p_zvoove_kontakt_id: status === "success" ? 9 : null,
        p_zvoove_contact_id: status === "success" ? 5 : null,
        p_zvoove_contact_db_id: status === "success" ? 0 : null,
      }),
    );
  }

  async function finalize(claimToken: string, status: string, attemptedFields: string[], errorCode: string | null = null) {
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: claimToken,
        p_status: status,
        p_error_code: errorCode,
        p_attempted_fields: attemptedFields,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
      }),
    );
  }

  function listActivity(page: number, pageSize: number, branch: Branch | null = "Mannheim") {
    return client.rpc("office_list_export_activity", { p_page: page, p_page_size: pageSize, p_office_branch: branch });
  }

  async function itemsFor(applicantId: string, branch: Branch = "Mannheim"): Promise<ActivityItem[]> {
    const page = expectRpcSuccess(await listActivity(1, 100, branch)) as ActivityPage[];
    return page[0].items.filter((item) => item.applicant_id === applicantId);
  }

  test("a ZIP export appears as kind 'zip' with filename, version and the actor's full name", async () => {
    const { applicantId } = await exportReadyApplicant();
    await recordZipExport(applicantId, "Activity_Zip_Export.zip");

    const [item] = await itemsFor(applicantId);
    expect(item).toMatchObject({
      kind: "zip",
      applicant_id: applicantId,
      generated_filename: "Activity_Zip_Export.zip",
      export_version: 1,
      actor_name: officeUserFullName,
      status: null,
      personalnummer: null,
    });
    expect(item.first_name).not.toBeNull();
    expect(Object.keys(item).sort()).toEqual(ALLOWED_ITEM_KEYS);
  });

  test("a finalized Zvoove attempt appears as kind 'zvoove' with status, fields, document counts and actor — never ids, tokens or checksums", async () => {
    const { applicantId, pnr } = await exportReadyLinkedApplicant();
    const claimToken = await acquireClaim(applicantId);
    await recordDocument(claimToken, applicantId, "reconciliation_required", "GB");
    await finalize(claimToken, "partial_success", ["birthDate", "gender"]);

    const [item] = await itemsFor(applicantId);
    expect(item).toMatchObject({
      kind: "zvoove",
      applicant_id: applicantId,
      status: "partial_success",
      personalnummer: pnr,
      attempted_fields: ["birthDate", "gender"],
      actor_name: officeUserFullName,
      error_code: null,
      generated_filename: null,
      export_version: null,
      documents_total: 1,
      documents_succeeded: 0,
      documents_failed: 0,
      documents_reconciliation_required: 1,
    });
    expect(Object.keys(item).sort()).toEqual(ALLOWED_ITEM_KEYS);
    const serialized = JSON.stringify(item);
    expect(serialized).not.toContain(claimToken);
    expect(serialized).not.toContain(VALID_SHA256);
    expect(serialized).not.toContain("300000001");
    expect(serialized).not.toContain(officeUserId);
  });

  test("a failed attempt carries its raw error code; a pending (unfinalized) attempt is listed as pending", async () => {
    const { applicantId: failedApplicant } = await exportReadyLinkedApplicant();
    const failedToken = await acquireClaim(failedApplicant);
    await finalize(failedToken, "failed", [], "invalid_country_mapping");

    const { applicantId: pendingApplicant } = await exportReadyLinkedApplicant();
    await acquireClaim(pendingApplicant);

    const [failed] = await itemsFor(failedApplicant);
    expect(failed).toMatchObject({ kind: "zvoove", status: "failed", error_code: "invalid_country_mapping", attempted_fields: [], documents_total: 0 });

    const [pending] = await itemsFor(pendingApplicant);
    expect(pending).toMatchObject({ kind: "zvoove", status: "pending", error_code: null });
  });

  test("ZIP and Zvoove history of the same applicant are listed together, newest first", async () => {
    const { applicantId } = await exportReadyLinkedApplicant();
    await recordZipExport(applicantId, "mixed-first.zip");
    const claimToken = await acquireClaim(applicantId);
    await finalize(claimToken, "success", ["gender"]);

    const items = await itemsFor(applicantId);
    expect(items.map((item) => item.kind)).toEqual(["zvoove", "zip"]);
  });

  test("the combined list is strictly ordered by occurred_at desc, kind asc, entry_id desc", async () => {
    const { applicantId: a } = await exportReadyLinkedApplicant();
    const { applicantId: b } = await exportReadyApplicant();
    // Batch rows share one generated_at — the tiebreakers must still order them.
    expectRpcSuccess(
      await client.rpc("office_record_batch_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_ids: [a, b],
        p_office_user_id: officeUserId,
        p_generated_filename: "PowerPeople_Export_2026-10-02_0900.zip",
      }),
    );
    await finalize(await acquireClaim(a), "already_current", []);

    const page = expectRpcSuccess(await listActivity(1, 100)) as ActivityPage[];
    const items = page[0].items;
    for (let i = 1; i < items.length; i += 1) {
      const previous = items[i - 1];
      const current = items[i];
      const previousTime = Date.parse(previous.occurred_at);
      const currentTime = Date.parse(current.occurred_at);
      expect(previousTime).toBeGreaterThanOrEqual(currentTime);
      if (previousTime === currentTime) {
        if (previous.kind === current.kind) {
          expect(previous.entry_id > current.entry_id).toBe(true);
        } else {
          expect(previous.kind < current.kind).toBe(true);
        }
      }
    }
  });

  test("pagination: consecutive pages within one snapshot concatenate to exactly the single-page result — no gaps, no duplicates", async () => {
    const { applicantId: a } = await exportReadyLinkedApplicant();
    const { applicantId: b } = await exportReadyApplicant();
    await recordZipExport(a, "paging-a.zip");
    await recordZipExport(b, "paging-b.zip");
    await finalize(await acquireClaim(a), "success", ["birthDate"]);

    // One REPEATABLE READ snapshot, so concurrently-running integration
    // files can't shift rows between the paged and unpaged reads.
    const connection = await dbPool.connect();
    try {
      await connection.query("begin isolation level repeatable read read only");
      const full = await connection.query(
        "select items, total_count from public.office_list_export_activity(1, 100, 'Mannheim')",
      );
      const fullItems = (full.rows[0].items as ActivityItem[]).map((item) => `${item.kind}:${item.entry_id}`);
      const totalCount = Number(full.rows[0].total_count);
      expect(totalCount).toBeGreaterThanOrEqual(3);

      const pageSize = 2;
      const paged: string[] = [];
      const pagesToRead = Math.ceil(Math.min(totalCount, 100) / pageSize);
      for (let page = 1; page <= pagesToRead; page += 1) {
        const result = await connection.query(
          "select items, total_count from public.office_list_export_activity($1, $2, 'Mannheim')",
          [page, pageSize],
        );
        expect(Number(result.rows[0].total_count)).toBe(totalCount);
        const items = result.rows[0].items as ActivityItem[];
        expect(items.length).toBeLessThanOrEqual(pageSize);
        paged.push(...items.map((item) => `${item.kind}:${item.entry_id}`));
      }
      await connection.query("commit");

      expect(paged.slice(0, fullItems.length)).toEqual(fullItems);
      expect(new Set(paged).size).toBe(paged.length);
    } finally {
      await connection.query("rollback").catch(() => undefined);
      connection.release();
    }
  });

  test("a page beyond the last page returns an empty items array with total_count still accurate", async () => {
    const { applicantId } = await exportReadyApplicant();
    await recordZipExport(applicantId, "beyond.zip");

    const result = expectRpcSuccess(await listActivity(99999, 25)) as ActivityPage[];
    expect(result[0].items).toEqual([]);
    expect(Number(result[0].total_count)).toBeGreaterThan(0);
  });

  describe("branch isolation", () => {
    test("another branch sees neither this branch's ZIP rows nor its Zvoove attempts", async () => {
      const { applicantId } = await exportReadyLinkedApplicant();
      await recordZipExport(applicantId, "mannheim-only.zip");
      await finalize(await acquireClaim(applicantId), "success", ["gender"]);

      expect(await itemsFor(applicantId, "Mannheim")).toHaveLength(2);
      expect(await itemsFor(applicantId, "Hannover")).toHaveLength(0);
    });

    test("this branch does not see another branch's ZIP rows", async () => {
      const { applicantId } = await exportReadyApplicant("Hannover", adminId);
      await recordZipExport(applicantId, "hannover-only.zip", "Hannover", adminId);

      expect(await itemsFor(applicantId, "Hannover")).toHaveLength(1);
      expect(await itemsFor(applicantId, "Mannheim")).toHaveLength(0);
    });
  });

  test("an actor whose account was deleted resolves to a null name, never a raw id", async () => {
    const departedEmail = generateSyntheticOfficeEmail();
    const departed = await ensureTestOfficeUser(client, { email: departedEmail, password: "Test-Password-1!", fullName: "Departed Tester" });
    const { applicantId } = await exportReadyLinkedApplicant();
    await recordZipExport(applicantId, "departed.zip", "Mannheim", departed.userId);
    await finalize(await acquireClaim(applicantId, departed.userId), "success", ["gender"]);
    await deleteTestOfficeUser(client, departedEmail);

    const items = await itemsFor(applicantId);
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.actor_name).toBeNull();
      expect(JSON.stringify(item)).not.toContain(departed.userId);
    }
  });

  describe("validation", () => {
    test("a missing office branch is rejected with P0004", async () => {
      expectRpcError(await listActivity(1, 25, null), "P0004");
    });

    test("page < 1 is rejected with P0004", async () => {
      expectRpcError(await listActivity(0, 25), "P0004");
    });

    test("page_size < 1 is rejected with P0004", async () => {
      expectRpcError(await listActivity(1, 0), "P0004");
    });

    test("page_size > 100 is rejected with P0004", async () => {
      expectRpcError(await listActivity(1, 101), "P0004");
    });
  });

  describe("hardening", () => {
    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', 'public.office_list_export_activity(integer, integer, public.branch_enum, text)', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
      const { rows } = await dbPool.query(
        "select has_function_privilege('service_role', 'public.office_list_export_activity(integer, integer, public.branch_enum, text)', 'EXECUTE') as has_execute",
      );
      expect(rows[0].has_execute).toBe(true);
    });

    test("SECURITY DEFINER with an empty, pinned search_path", async () => {
      const { rows } = await dbPool.query(
        "select prosecdef, proconfig from pg_proc where oid = 'public.office_list_export_activity(integer, integer, public.branch_enum, text)'::regprocedure",
      );
      expect(rows[0].prosecdef).toBe(true);
      expect(rows[0].proconfig).toEqual(['search_path=""']);
    });

    test("the existing ZIP-only office_list_export_history is still present and unchanged in signature", async () => {
      const { rows } = await dbPool.query(
        "select count(*)::int as n from pg_proc where oid = 'public.office_list_export_history(integer, integer, public.branch_enum)'::regprocedure",
      );
      expect(rows[0].n).toBe(1);
    });
  });

  describe("office_get_zvoove_export_attempt", () => {
    const ALLOWED_ATTEMPT_KEYS = [
      "attempt_id",
      "created_at",
      "resolved_at",
      "status",
      "scope",
      "personalnummer",
      "error_code",
      "attempted_fields",
      "actor_name",
      "documents",
    ].sort();
    const ALLOWED_DOCUMENT_KEYS = [
      "document_export_id",
      "document_type",
      "document_route",
      "status",
      "error_code",
      "error_http_status",
      "created_at",
    ].sort();

    function getAttempt(attemptId: string, branch: Branch | null) {
      return client.rpc("office_get_zvoove_export_attempt", { p_attempt_id: attemptId, p_office_branch: branch });
    }

    async function finalizedAttemptWithDocument(): Promise<{ attemptId: string; applicantId: string; pnr: string; claimToken: string }> {
      const { applicantId, pnr } = await exportReadyLinkedApplicant();
      const claimToken = await acquireClaim(applicantId);
      await recordDocument(claimToken, applicantId, "success", "GB");
      await finalize(claimToken, "partial_success", ["birthDate", "gender"]);
      const [item] = await itemsFor(applicantId);
      return { attemptId: item.entry_id, applicantId, pnr, claimToken };
    }

    test("the correct branch gets the attempt with its documents and the actor's full name", async () => {
      const { attemptId, pnr } = await finalizedAttemptWithDocument();

      const rows = expectRpcSuccess(await getAttempt(attemptId, "Mannheim")) as { attempt: Record<string, unknown> }[];

      expect(rows).toHaveLength(1);
      const attempt = rows[0].attempt;
      expect(attempt).toMatchObject({
        attempt_id: attemptId,
        status: "partial_success",
        personalnummer: pnr,
        error_code: null,
        attempted_fields: ["birthDate", "gender"],
        actor_name: officeUserFullName,
      });
      expect(attempt.resolved_at).not.toBeNull();
      const documents = attempt.documents as Record<string, unknown>[];
      expect(documents).toHaveLength(1);
      expect(documents[0]).toMatchObject({ document_type: "infection_protection_instruction", document_route: "GB", status: "success", error_code: null, error_http_status: null });
    });

    test("only the whitelisted keys are returned — no claim token, checksum, Kontakt/contact ids, resource ids or user ids", async () => {
      const { attemptId, applicantId, claimToken } = await finalizedAttemptWithDocument();

      const rows = expectRpcSuccess(await getAttempt(attemptId, "Mannheim")) as { attempt: Record<string, unknown> }[];
      const attempt = rows[0].attempt;

      expect(Object.keys(attempt).sort()).toEqual(ALLOWED_ATTEMPT_KEYS);
      for (const document of attempt.documents as Record<string, unknown>[]) {
        expect(Object.keys(document).sort()).toEqual(ALLOWED_DOCUMENT_KEYS);
      }
      const serialized = JSON.stringify(attempt);
      expect(serialized).not.toContain(claimToken);
      expect(serialized).not.toContain(VALID_SHA256);
      expect(serialized).not.toContain("300000001");
      expect(serialized).not.toContain(officeUserId);
      expect(serialized).not.toContain(applicantId);
      // recordDocument() stored Kontakt 9 / contact 5 / contactDb 0 for a success row.
      expect(serialized).not.toMatch(/"zvoove_(kontakt|contact|contact_db)_id"/);
    });

    test("another branch gets no rows — indistinguishable from a nonexistent attempt", async () => {
      const { attemptId } = await finalizedAttemptWithDocument();

      const wrongBranch = expectRpcSuccess(await getAttempt(attemptId, "Hannover")) as unknown[];
      const nonexistent = expectRpcSuccess(await getAttempt(randomUUID(), "Mannheim")) as unknown[];

      expect(wrongBranch).toEqual([]);
      expect(nonexistent).toEqual([]);
    });

    test("a ZIP export id is not a Zvoove attempt and returns no rows", async () => {
      const { applicantId } = await exportReadyApplicant();
      await recordZipExport(applicantId, "not-an-attempt.zip");
      const [zip] = await itemsFor(applicantId);

      expect(expectRpcSuccess(await getAttempt(zip.entry_id, "Mannheim"))).toEqual([]);
    });

    test("a missing office branch is rejected with P0004", async () => {
      expectRpcError(await getAttempt(randomUUID(), null), "P0004");
    });

    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', 'public.office_get_zvoove_export_attempt(uuid, public.branch_enum)', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
      const { rows } = await dbPool.query(
        "select has_function_privilege('service_role', 'public.office_get_zvoove_export_attempt(uuid, public.branch_enum)', 'EXECUTE') as has_execute",
      );
      expect(rows[0].has_execute).toBe(true);
    });

    test("SECURITY DEFINER with an empty, pinned search_path", async () => {
      const { rows } = await dbPool.query(
        "select prosecdef, proconfig from pg_proc where oid = 'public.office_get_zvoove_export_attempt(uuid, public.branch_enum)'::regprocedure",
      );
      expect(rows[0].prosecdef).toBe(true);
      expect(rows[0].proconfig).toEqual(['search_path=""']);
    });
  });
});
