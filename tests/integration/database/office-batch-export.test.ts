import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient, setApplicantWorkflowExportedForTest } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile, verifyRequiredDocumentsForTest } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

describe.skipIf(!hasIsolatedTestEnvironment)("Batch export: office_record_batch_applicant_export", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function transition(applicantId: string, targetStatus: string, clarificationReason: string | null = null) {
    return expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: targetStatus,
        p_office_user_id: officeUserId,
        p_clarification_reason: clarificationReason,
        p_office_branch: "Mannheim",
      }),
    );
  }

  function recordBatchExport(applicantIds: string[], filename: string) {
    return client.rpc("office_record_batch_applicant_export", {
      p_applicant_ids: applicantIds,
      p_office_user_id: officeUserId,
      p_generated_filename: filename,
      p_office_branch: "Mannheim",
    });
  }

  async function historyRowsFor(applicantId: string) {
    const { data } = await client
      .from("applicant_export_history")
      .select("export_version, generated_filename, generated_by")
      .eq("applicant_id", applicantId)
      .order("export_version", { ascending: true });
    return data ?? [];
  }

  /** A fully-submitted, export_ready EU applicant. */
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
    await transition(applicantId, "export_ready");
    return { applicantId };
  }

  describe("happy path", () => {
    test("every applicant in the batch gets version 1 on first export, sharing the same generated_filename", async () => {
      const { applicantId: a } = await exportReadyApplicant();
      const { applicantId: b } = await exportReadyApplicant();

      const rows = expectRpcSuccess(await recordBatchExport([a, b], "PowerPeople_Export_2026-08-16_1430.zip")) as {
        applicant_id: string;
        export_version: number;
        generated_at: string;
      }[];

      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.export_version).toBe(1);
        expect(row.generated_at).not.toBeNull();
      }

      const historyA = await historyRowsFor(a);
      const historyB = await historyRowsFor(b);
      expect(historyA).toHaveLength(1);
      expect(historyB).toHaveLength(1);
      expect(historyA[0].generated_filename).toBe("PowerPeople_Export_2026-08-16_1430.zip");
      expect(historyB[0].generated_filename).toBe("PowerPeople_Export_2026-08-16_1430.zip");
      expect(historyA[0].generated_by).toBe(officeUserId);
    });

    test("re-batching the same applicants later increments each one's version independently of a single-export re-export", async () => {
      const { applicantId: a } = await exportReadyApplicant();
      const { applicantId: b } = await exportReadyApplicant();

      await recordBatchExport([a, b], "batch-1.zip");
      // a single-applicant export in between, using the existing,
      // unmodified RPC — proves the two RPCs share one version sequence
      // per applicant, not two independent counters.
      expectRpcSuccess(
        await client.rpc("office_record_applicant_export", {
          p_applicant_id: a,
          p_office_user_id: officeUserId,
          p_generated_filename: "solo.zip",
          p_office_branch: "Mannheim",
        }),
      );
      await recordBatchExport([a, b], "batch-2.zip");

      const historyA = await historyRowsFor(a);
      const historyB = await historyRowsFor(b);
      expect(historyA.map((r) => r.export_version)).toEqual([1, 2, 3]);
      expect(historyB.map((r) => r.export_version)).toEqual([1, 2]);
    });
  });

  describe("all-or-nothing atomicity (ticket correction #3)", () => {
    test("one applicant no longer export_ready aborts the WHOLE batch — no history row for anyone, including the eligible ones", async () => {
      const { applicantId: eligible } = await exportReadyApplicant();
      const { applicantId: notEligible } = await createSyntheticApplicant(client);
      tracker.track(notEligible);
      await completeEuApplicantProfile(client, notEligible, { employmentV2: true });
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: notEligible,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "v1",
        }),
      );
      // status is 'new', not 'export_ready'.

      expectRpcError(await recordBatchExport([eligible, notEligible], "batch.zip"), "P0003");

      expect(await historyRowsFor(eligible)).toHaveLength(0);
      expect(await historyRowsFor(notEligible)).toHaveLength(0);
    });

    test("one applicant with no workflow row at all also aborts the whole batch, rolling back any already-inserted rows", async () => {
      const { applicantId: eligible } = await exportReadyApplicant();
      const { applicantId: neverSubmitted } = await createSyntheticApplicant(client);
      tracker.track(neverSubmitted);
      // still in_progress — no applicant_office_workflow row exists yet.

      expectRpcError(await recordBatchExport([eligible, neverSubmitted], "batch.zip"), "P0002");

      expect(await historyRowsFor(eligible)).toHaveLength(0);
    });

    test("an unknown applicant id in the batch aborts it entirely", async () => {
      const { applicantId: eligible } = await exportReadyApplicant();

      expectRpcError(await recordBatchExport([eligible, ZERO_UUID], "batch.zip"), "P0002");

      expect(await historyRowsFor(eligible)).toHaveLength(0);
    });

    test("ordering within the input array doesn't matter — the ineligible applicant still aborts everything regardless of position", async () => {
      const { applicantId: eligible } = await exportReadyApplicant();
      const { applicantId: notEligible } = await createSyntheticApplicant(client);
      tracker.track(notEligible);
      // still in_progress.

      expectRpcError(await recordBatchExport([notEligible, eligible], "batch.zip"), "P0002");

      expect(await historyRowsFor(eligible)).toHaveLength(0);
    });
  });

  describe("input validation", () => {
    test("an empty applicant id array is rejected with P0004", async () => {
      expectRpcError(await recordBatchExport([], "batch.zip"), "P0004");
    });

    test("a duplicate applicant id in the array is rejected with P0004, not silently deduplicated", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcError(await recordBatchExport([applicantId, applicantId], "batch.zip"), "P0004");
      expect(await historyRowsFor(applicantId)).toHaveLength(0);
    });

    test("a null element in the array is rejected with P0004", async () => {
      const { applicantId } = await exportReadyApplicant();
      const { error } = await client.rpc("office_record_batch_applicant_export", {
        p_applicant_ids: [applicantId, null],
        p_office_user_id: officeUserId,
        p_generated_filename: "batch.zip",
        p_office_branch: "Mannheim",
      });
      expect(error?.code).toBe("P0004");
    });

    test("an empty filename is rejected with P0004 (delegates to office_record_applicant_export's own validation)", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcError(await recordBatchExport([applicantId], ""), "P0004");
    });
  });

  describe("concurrency", () => {
    test("two overlapping concurrent batches touching the same applicant never assign the same version, and neither loses a row", async () => {
      const { applicantId: shared } = await exportReadyApplicant();
      const { applicantId: onlyInFirst } = await exportReadyApplicant();
      const { applicantId: onlyInSecond } = await exportReadyApplicant();

      const results = await Promise.all([
        recordBatchExport([shared, onlyInFirst], "batch-first.zip"),
        recordBatchExport([shared, onlyInSecond], "batch-second.zip"),
      ]);
      for (const result of results) {
        expect(result.error).toBeNull();
      }

      const sharedHistory = await historyRowsFor(shared);
      expect(sharedHistory.map((r) => r.export_version).sort((a, b) => a - b)).toEqual([1, 2]);
      expect(await historyRowsFor(onlyInFirst)).toHaveLength(1);
      expect(await historyRowsFor(onlyInSecond)).toHaveLength(1);
    });
  });

  // Ticket T9.4: office_record_batch_applicant_export delegates entirely
  // to office_record_applicant_export per applicant, which no longer
  // mutates applicant_office_workflow at all — this proves the batch
  // path actually inherits that fix, rather than relying on code-reading
  // alone (a prior review round flagged this as an untested assumption).
  describe("workflow neutrality (T9.4) — batch ZIP export never mutates applicant_office_workflow", () => {
    async function workflowStatus(applicantId: string): Promise<string> {
      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as { status: string }[];
      return rows[0].status;
    }

    async function exportedTransitions(applicantId: string) {
      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow_history", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as { from_status: string | null; to_status: string }[];
      return history.filter((e) => e.to_status === "exported");
    }

    test("A. a batch containing an export_ready applicant leaves it at export_ready, with no export_ready -> exported event, and still records history", async () => {
      const { applicantId } = await exportReadyApplicant();

      const rows = expectRpcSuccess(await recordBatchExport([applicantId], "batch-export-ready.zip")) as {
        export_version: number;
      }[];
      expect(rows[0].export_version).toBe(1);

      expect(await workflowStatus(applicantId)).toBe("export_ready");
      expect(await exportedTransitions(applicantId)).toHaveLength(0);
    });

    test("B. a batch containing an already-exported applicant leaves it at exported, with no additional transition event, and still records history", async () => {
      const { applicantId } = await exportReadyApplicant();
      // Directly simulate the ONLY current path to 'exported'
      // (zvoove_export_finalize_attempt) — this file's own concern is
      // the batch ZIP RPC's behavior, not Zvoove's.
      await setApplicantWorkflowExportedForTest(dbPool, applicantId);

      const rows = expectRpcSuccess(await recordBatchExport([applicantId], "batch-already-exported.zip")) as {
        export_version: number;
      }[];
      expect(rows[0].export_version).toBe(1);

      expect(await workflowStatus(applicantId)).toBe("exported");
      expect(await exportedTransitions(applicantId)).toHaveLength(0);
    });

    test("C. a mixed batch (one export_ready, one already-exported) is workflow-neutral for both, and versions/history remain correct for each", async () => {
      const { applicantId: readyId } = await exportReadyApplicant();
      const { applicantId: exportedId } = await exportReadyApplicant();
      await setApplicantWorkflowExportedForTest(dbPool, exportedId);

      const rows = expectRpcSuccess(await recordBatchExport([readyId, exportedId], "batch-mixed.zip")) as {
        applicant_id: string;
        export_version: number;
      }[];
      expect(rows.find((r) => r.applicant_id === readyId)?.export_version).toBe(1);
      expect(rows.find((r) => r.applicant_id === exportedId)?.export_version).toBe(1);

      expect(await workflowStatus(readyId)).toBe("export_ready");
      expect(await workflowStatus(exportedId)).toBe("exported");
      expect(await exportedTransitions(readyId)).toHaveLength(0);
      expect(await exportedTransitions(exportedId)).toHaveLength(0);

      expect(await historyRowsFor(readyId)).toHaveLength(1);
      expect(await historyRowsFor(exportedId)).toHaveLength(1);
    });
  });

  describe("permissions", () => {
    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', 'office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum)', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
    });
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)("office_get_applicant_export_history", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let officeUserFullName: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserFullName = `Sabine Testbüro ${Date.now()}`;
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

  function getHistory(applicantId: string) {
    return client.rpc("office_get_applicant_export_history", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
    });
  }

  test("returns an empty array for an export_ready applicant with no export yet — not an error", async () => {
    const { applicantId } = await exportReadyApplicant();
    const rows = expectRpcSuccess(await getHistory(applicantId)) as unknown[];
    expect(rows).toEqual([]);
  });

  test("resolves generated_by to the office user's full_name, not a raw id", async () => {
    const { applicantId } = await exportReadyApplicant();
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "Export.zip",
      }),
    );

    const rows = expectRpcSuccess(await getHistory(applicantId)) as {
      export_id: string;
      generated_at: string;
      generated_filename: string;
      export_version: number;
      generated_by_name: string | null;
    }[];

    expect(rows).toHaveLength(1);
    expect(rows[0].generated_by_name).toBe(officeUserFullName);
    expect(rows[0].generated_filename).toBe("Export.zip");
    expect(rows[0].export_version).toBe(1);
  });

  test("orders history newest first", async () => {
    const { applicantId } = await exportReadyApplicant();
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "v1.zip",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "v2.zip",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_record_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_generated_filename: "v3.zip",
      }),
    );

    const rows = expectRpcSuccess(await getHistory(applicantId)) as { export_version: number }[];
    expect(rows.map((r) => r.export_version)).toEqual([3, 2, 1]);
  });

  test("a batch export's history rows are visible and correlated by their shared generated_filename", async () => {
    const { applicantId: a } = await exportReadyApplicant();
    const { applicantId: b } = await exportReadyApplicant();

    expectRpcSuccess(
      await client.rpc("office_record_batch_applicant_export", {
        p_office_branch: "Mannheim",
        p_applicant_ids: [a, b],
        p_office_user_id: officeUserId,
        p_generated_filename: "PowerPeople_Export_2026-08-16_1430.zip",
      }),
    );

    const rowsA = expectRpcSuccess(await getHistory(a)) as { generated_filename: string }[];
    const rowsB = expectRpcSuccess(await getHistory(b)) as { generated_filename: string }[];
    expect(rowsA[0].generated_filename).toBe("PowerPeople_Export_2026-08-16_1430.zip");
    expect(rowsB[0].generated_filename).toBe(rowsA[0].generated_filename);
  });

  test("an unknown applicant id is rejected with P0002", async () => {
    expectRpcError(await getHistory(ZERO_UUID), "P0002");
  });

  describe("permissions", () => {
    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', 'office_get_applicant_export_history(uuid, public.branch_enum)', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
    });
  });
});
