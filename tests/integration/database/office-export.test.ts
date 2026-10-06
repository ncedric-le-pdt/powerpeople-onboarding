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

describe.skipIf(!hasIsolatedTestEnvironment)("office_record_applicant_export", () => {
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

  function recordExport(applicantId: string, filename: string) {
    return client.rpc("office_record_applicant_export", {
      p_applicant_id: applicantId,
      p_office_user_id: officeUserId,
      p_generated_filename: filename,
      p_office_branch: "Mannheim",
    });
  }

  /** A fully-submitted, export_ready EU applicant. */
  async function exportReadyApplicant(): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    // Ticket T11: document upload/confirm requires applicants.status =
    // 'in_progress' — must happen before submit_applicant_onboarding.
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

  describe("eligibility", () => {
    test("export_ready applicant: succeeds and returns version 1", async () => {
      const { applicantId } = await exportReadyApplicant();

      const rows = expectRpcSuccess(await recordExport(applicantId, "Anna_Muster_2026-08-15_Export.zip")) as {
        export_version: number;
        generated_at: string;
      }[];
      expect(rows).toHaveLength(1);
      expect(rows[0].export_version).toBe(1);
      expect(rows[0].generated_at).not.toBeNull();
    });

    test("a workflow not yet export_ready (e.g. submitted) is rejected with P0003", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "v1",
        }),
      );

      expectRpcError(await recordExport(applicantId, "x.zip"), "P0003");
    });

    test("supplied (not yet export_ready) is rejected with P0003", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "v1",
        }),
      );
      await transition(applicantId, "missing_info_requested", "x");
      await transition(applicantId, "supplied");

      expectRpcError(await recordExport(applicantId, "x.zip"), "P0003");
    });

    test("an applicant with no workflow row (still in_progress) is rejected with P0002", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);

      expectRpcError(await recordExport(applicantId, "x.zip"), "P0002");
    });

    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(await recordExport(ZERO_UUID, "x.zip"), "P0002");
    });
  });

  describe("validation", () => {
    test("an empty filename is rejected with P0004", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcError(await recordExport(applicantId, ""), "P0004");
    });

    test("a whitespace-only filename is rejected with P0004", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcError(await recordExport(applicantId, "   "), "P0004");
    });

    test("a filename over 255 characters is rejected with P0004", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcError(await recordExport(applicantId, "x".repeat(256) + ".zip"), "P0004");
    });

    test("a filename is trimmed before being stored", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcSuccess(await recordExport(applicantId, "  Export.zip  "));

      const { data: row } = await client
        .from("applicant_export_history")
        .select("generated_filename")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.generated_filename).toBe("Export.zip");
    });
  });

  // Ticket T9.4: the ZIP/document bundle export is now workflow-neutral
  // — a confirmed structured Zvoove export (zvoove_export_finalize_attempt,
  // see zvoove-export-foundation.test.ts) is the sole authoritative
  // export_ready -> exported mechanism now.
  describe("workflow neutrality — ZIP export never mutates applicant_office_workflow (T9.4)", () => {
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

    test("a ZIP export from export_ready leaves the workflow at export_ready and logs no transition event", async () => {
      const { applicantId } = await exportReadyApplicant();

      expectRpcSuccess(await recordExport(applicantId, "Export.zip"));

      expect(await workflowStatus(applicantId)).toBe("export_ready");
      expect(await exportedTransitions(applicantId)).toHaveLength(0);
    });

    test("a ZIP export from an already-exported applicant (e.g. via a confirmed Zvoove export) leaves the workflow at exported and logs no additional transition event", async () => {
      const { applicantId } = await exportReadyApplicant();
      // Directly simulate the ONLY current path to 'exported'
      // (zvoove_export_finalize_attempt) without pulling in the full
      // Zvoove claim/finalize flow, which is this file's own concern —
      // this test is about the ZIP RPC's behavior, not Zvoove's.
      await setApplicantWorkflowExportedForTest(dbPool, applicantId);

      const result = expectRpcSuccess(await recordExport(applicantId, "Export-v1.zip")) as { export_version: number }[];
      expect(result[0].export_version).toBe(1);

      expect(await workflowStatus(applicantId)).toBe("exported");
      expect(await exportedTransitions(applicantId)).toHaveLength(0);
    });

    test("repeated ZIP exports never log a transition event regardless of eligibility state, and history/versioning still work exactly as before", async () => {
      const { applicantId } = await exportReadyApplicant();
      expectRpcSuccess(await recordExport(applicantId, "Export-v1.zip"));

      const second = expectRpcSuccess(await recordExport(applicantId, "Export-v2.zip")) as { export_version: number }[];
      expect(second[0].export_version).toBe(2);

      expect(await workflowStatus(applicantId)).toBe("export_ready");
      expect(await exportedTransitions(applicantId)).toHaveLength(0);
    });

    test("office_transition_applicant_workflow never allows a client-requested transition to 'exported'", async () => {
      const { applicantId } = await exportReadyApplicant();

      expectRpcError(
        await client.rpc("office_transition_applicant_workflow", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_target_status: "exported",
          p_office_user_id: officeUserId,
          p_clarification_reason: null,
        }),
        "P0004",
      );
    });
  });

  describe("version numbering — export_ready/exported are both eligible, so every export (first or repeat) still increments", () => {
    test("repeated exports for the same applicant increment the version naturally: 1, 2, 3", async () => {
      const { applicantId } = await exportReadyApplicant();

      const first = expectRpcSuccess(await recordExport(applicantId, "Export.zip")) as { export_version: number }[];
      const second = expectRpcSuccess(await recordExport(applicantId, "Export.zip")) as { export_version: number }[];
      const third = expectRpcSuccess(await recordExport(applicantId, "Export.zip")) as { export_version: number }[];

      expect(first[0].export_version).toBe(1);
      expect(second[0].export_version).toBe(2);
      expect(third[0].export_version).toBe(3);
    });

    test("each export creates its own append-only history row — nothing is overwritten", async () => {
      const { applicantId } = await exportReadyApplicant();
      await recordExport(applicantId, "Export-v1.zip");
      await recordExport(applicantId, "Export-v2.zip");

      const { data: rows } = await client
        .from("applicant_export_history")
        .select("export_version, generated_filename, generated_by")
        .eq("applicant_id", applicantId)
        .order("export_version", { ascending: true });
      expect(rows).toHaveLength(2);
      expect(rows![0]).toMatchObject({ export_version: 1, generated_filename: "Export-v1.zip", generated_by: officeUserId });
      expect(rows![1]).toMatchObject({ export_version: 2, generated_filename: "Export-v2.zip", generated_by: officeUserId });
    });

    test("version numbering is independent per applicant", async () => {
      const { applicantId: applicantA } = await exportReadyApplicant();
      const { applicantId: applicantB } = await exportReadyApplicant();

      await recordExport(applicantA, "A-1.zip");
      await recordExport(applicantA, "A-2.zip");
      const bResult = expectRpcSuccess(await recordExport(applicantB, "B-1.zip")) as { export_version: number }[];

      expect(bResult[0].export_version).toBe(1);
    });

    test("concurrent export calls for the same applicant never assign the same version", async () => {
      const { applicantId } = await exportReadyApplicant();

      const results = await Promise.all([
        recordExport(applicantId, "concurrent-1.zip"),
        recordExport(applicantId, "concurrent-2.zip"),
        recordExport(applicantId, "concurrent-3.zip"),
      ]);
      for (const result of results) {
        expect(result.error).toBeNull();
      }

      const { data: rows } = await client
        .from("applicant_export_history")
        .select("export_version")
        .eq("applicant_id", applicantId);
      const versions = rows!.map((r) => r.export_version).sort((a, b) => a - b);
      expect(versions).toEqual([1, 2, 3]);
    });
  });

  describe("permissions", () => {
    test("no public/anon/authenticated execution — service_role only", async () => {
      for (const role of ["public", "anon", "authenticated"] as const) {
        const { rows } = await dbPool.query(
          `select has_function_privilege('${role}', 'office_record_applicant_export(uuid, uuid, text, public.branch_enum)', 'EXECUTE') as has_execute`,
        );
        expect(rows[0].has_execute).toBe(false);
      }
    });
  });
});
