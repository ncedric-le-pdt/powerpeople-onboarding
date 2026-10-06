import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile, verifyRequiredDocumentsForTest } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("office_list_export_history", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let officeUserFullName: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserFullName = `Global History Tester ${Date.now()}`;
    const officeUser = await ensureTestOfficeUser(client, {
      email: officeEmail,
      password: "Test-Password-1!",
      fullName: officeUserFullName,
    });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function exportReadyApplicant(): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker);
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
        p_office_user_id: officeUserId,
        p_clarification_reason: null,
        p_office_branch: "Mannheim",
      }),
    );
    return { applicantId };
  }

  function listHistory(page: number, pageSize: number) {
    return client.rpc("office_list_export_history", {
      p_page: page,
      p_page_size: pageSize,
      p_office_branch: "Mannheim",
    });
  }

  test("an applicant's row appears via the RPC only after being recorded, not before", async () => {
    // Scoped by this test's own freshly-generated applicantId, never by
    // a global total_count delta — Vitest runs integration test *files*
    // concurrently by default, and every one of them writes into this
    // same shared applicant_export_history table, so a bare
    // before/after total_count comparison is inherently racy (another
    // file's own RPC call can land in that exact window). Presence/
    // absence of this one applicant's own row is immune to that noise:
    // applicantId is a fresh UUID no concurrently-running test can ever
    // collide with.
    const { applicantId } = await exportReadyApplicant();

    const before = expectRpcSuccess(await listHistory(1, 100)) as { items: { applicant_id: string }[] }[];
    expect(before[0].items.some((item) => item.applicant_id === applicantId)).toBe(false);

    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "solo.zip",
      }),
    );

    const after = expectRpcSuccess(await listHistory(1, 100)) as { items: { applicant_id: string }[] }[];
    expect(after[0].items.some((item) => item.applicant_id === applicantId)).toBe(true);
  });

  test("resolves applicant name and generated_by to human-readable values, never a raw id", async () => {
    const { applicantId } = await exportReadyApplicant();
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "Global_History_Export.zip",
      }),
    );

    const rows = expectRpcSuccess(await listHistory(1, 100)) as {
      items: {
        export_id: string;
        applicant_id: string;
        first_name: string | null;
        last_name: string | null;
        generated_filename: string;
        generated_by_name: string | null;
      }[];
    }[];

    const row = rows[0].items.find((item) => item.applicant_id === applicantId);
    expect(row).toBeDefined();
    expect(row!.generated_filename).toBe("Global_History_Export.zip");
    expect(row!.generated_by_name).toBe(officeUserFullName);
    expect(row!.first_name).not.toBeNull();
  });

  test("cross-applicant: exports for two different applicants both appear", async () => {
    const { applicantId: a } = await exportReadyApplicant();
    const { applicantId: b } = await exportReadyApplicant();

    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: a,
        p_office_user_id: officeUserId,
        p_generated_filename: "cross-a.zip",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: b,
        p_office_user_id: officeUserId,
        p_generated_filename: "cross-b.zip",
      }),
    );

    const rows = expectRpcSuccess(await listHistory(1, 100)) as {
      items: { applicant_id: string; generated_filename: string }[];
    }[];
    const filenames = rows[0].items.map((item) => item.generated_filename);
    expect(filenames).toContain("cross-a.zip");
    expect(filenames).toContain("cross-b.zip");
  });

  test("batch exports produce multiple rows sharing the same outer filename — both visible here", async () => {
    const { applicantId: a } = await exportReadyApplicant();
    const { applicantId: b } = await exportReadyApplicant();

    expectRpcSuccess(
      await client.rpc("office_record_batch_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_ids: [a, b],
        p_office_user_id: officeUserId,
        p_generated_filename: "PowerPeople_Export_2026-08-20_0900.zip",
      }),
    );

    const rows = expectRpcSuccess(await listHistory(1, 100)) as {
      items: { applicant_id: string; generated_filename: string }[];
    }[];
    const batchRows = rows[0].items.filter(
      (item) => item.generated_filename === "PowerPeople_Export_2026-08-20_0900.zip",
    );
    expect(batchRows.map((r) => r.applicant_id).sort()).toEqual([a, b].sort());
  });

  test("orders newest first across applicants", async () => {
    const { applicantId: a } = await exportReadyApplicant();
    const { applicantId: b } = await exportReadyApplicant();

    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: a,
        p_office_user_id: officeUserId,
        p_generated_filename: "order-1.zip",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: b,
        p_office_user_id: officeUserId,
        p_generated_filename: "order-2.zip",
      }),
    );

    const rows = expectRpcSuccess(await listHistory(1, 100)) as {
      items: { generated_filename: string; generated_at: string }[];
    }[];
    const order1Index = rows[0].items.findIndex((item) => item.generated_filename === "order-1.zip");
    const order2Index = rows[0].items.findIndex((item) => item.generated_filename === "order-2.zip");
    // order-2 was recorded after order-1, so it must sort earlier (newest first).
    expect(order2Index).toBeLessThan(order1Index);
  });

  test("pagination: page_size limits items and total_count reflects the full set", async () => {
    const applicants = [];
    for (let i = 0; i < 3; i += 1) {
      applicants.push(await exportReadyApplicant());
    }
    for (const { applicantId } of applicants) {
      expectRpcSuccess(
        await client.rpc("office_record_applicant_export", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_office_user_id: officeUserId,
          p_generated_filename: `page-test-${applicantId}.zip`,
        }),
      );
    }

    const firstPage = expectRpcSuccess(await listHistory(1, 2)) as { items: unknown[]; total_count: number }[];
    expect(firstPage[0].items.length).toBeLessThanOrEqual(2);
    expect(firstPage[0].total_count).toBeGreaterThanOrEqual(3);
  });

  test("page beyond the last page returns an empty items array, not an error, with total_count still accurate", async () => {
    const { applicantId } = await exportReadyApplicant();
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "beyond.zip",
      }),
    );

    const result = expectRpcSuccess(await listHistory(99999, 25)) as { items: unknown[]; total_count: number }[];
    expect(result[0].items).toEqual([]);
    expect(result[0].total_count).toBeGreaterThan(0);
  });

  describe("validation", () => {
    test("page < 1 is rejected with P0004", async () => {
      expectRpcError(await listHistory(0, 25), "P0004");
    });

    test("page_size < 1 is rejected with P0004", async () => {
      expectRpcError(await listHistory(1, 0), "P0004");
    });

    test("page_size > 100 is rejected with P0004", async () => {
      expectRpcError(await listHistory(1, 101), "P0004");
    });
  });

  describe("permissions", () => {
    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', 'office_list_export_history(integer, integer, public.branch_enum)', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
    });
  });
});
