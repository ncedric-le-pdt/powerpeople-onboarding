import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient, setApplicantWorkflowExportedForTest } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile, verifyRequiredDocumentsForTest } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type DashboardRow = {
  count_new: number;
  count_missing_info_requested: number;
  count_supplied: number;
  count_export_ready: number;
  recently_submitted: {
    applicant_id: string;
    first_name: string | null;
    last_name: string | null;
    submitted_at: string;
    workflow_status: string | null;
  }[];
  export_ready_applicants: { applicant_id: string; first_name: string | null; last_name: string | null; export_ready_at: string }[];
  exported_applicants: { applicant_id: string; first_name: string | null; last_name: string | null; exported_at: string }[];
};

// office_get_dashboard_summary aggregates across *every* submitted
// applicant globally — unlike office_list_applicants' own tests, there
// is no p_search-style scoping parameter to isolate one test's synthetic
// data from another concurrently-running test file's. Count assertions
// below are therefore delta-based or snapshot-compared (see
// snapshotCompare) rather than exact-absolute-value, and list assertions
// check membership/field-correctness for this test's own applicant_id
// rather than exact array equality — both are robust to whatever else is
// concurrently alive in the shared local database.
describe.skipIf(!hasIsolatedTestEnvironment)("Office dashboard summary", () => {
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

  /**
   * `withDocuments`, when true, uploads+confirms+office-verifies every
   * required document BEFORE submission — prepare_document_upload/
   * confirm_document_upload require applicants.status = 'in_progress',
   * so this must happen before submit_applicant_onboarding, never after
   * (Ticket T11).
   */
  async function submittedApplicant(withDocuments = false): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    if (withDocuments) {
      await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker);
    }
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: withDocuments,
        p_privacy_notice_version: "v1",
      }),
    );
    return { applicantId };
  }

  async function transition(applicantId: string, targetStatus: string, clarificationReason: string | null = null) {
    return client.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: targetStatus,
      p_office_user_id: officeUserId,
      p_clarification_reason: clarificationReason,
      p_office_branch: "Mannheim",
    });
  }

  /**
   * Submits and marks export_ready, then moves the workflow directly to
   * 'exported'. Ticket T9.4: office_record_applicant_export (ZIP) no
   * longer transitions the workflow — only a confirmed Zvoove structured
   * export (zvoove_export_finalize_attempt) does that now, which is
   * exercised in its own right by zvoove-export-foundation.test.ts. This
   * dashboard test file's own concern is dashboard summary/filtering
   * behavior for an applicant already at 'exported', not how it got
   * there, so a direct SQL update is the correct, workflow-neutral way
   * to reach that fixture state here.
   */
  async function exportedApplicant(): Promise<{ applicantId: string }> {
    const { applicantId } = await submittedApplicant(true);
    expectRpcSuccess(await transition(applicantId, "export_ready"));
    await setApplicantWorkflowExportedForTest(dbPool, applicantId);
    return { applicantId };
  }

  async function dashboardSummary(): Promise<DashboardRow> {
    const rows = expectRpcSuccess(
      await client.rpc("office_get_dashboard_summary", { p_office_branch: "Mannheim" }),
    ) as DashboardRow[];
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  describe("workflow-state counts", () => {
    // office_get_dashboard_summary deliberately has no scoping parameter
    // (it's a fixed, global overview by design) — unlike
    // office_list_applicants' own tests, which isolate themselves with a
    // unique p_search marker, there is no way to isolate this test's own
    // synthetic data from whatever else is concurrently alive in the
    // shared local database while the full integration suite runs
    // multiple files in parallel.
    //
    // Comparing the RPC's counts against an independently-written SQL
    // aggregate over the *same* instant sidesteps the whole class of
    // problem: both queries run on the same connection inside one
    // REPEATABLE READ transaction, which gives them an identical
    // database snapshot as of the transaction's start.
    async function snapshotCompare(): Promise<{
      rpc: Record<string, number>;
      reference: Record<string, number>;
    }> {
      const snapshotClient = await dbPool.connect();
      try {
        await snapshotClient.query("begin isolation level repeatable read");
        const rpcResult = await snapshotClient.query(
          "select * from public.office_get_dashboard_summary($1)",
          ["Mannheim"],
        );
        const reference = await snapshotClient.query(
          `select
             count(*) filter (where w.status = 'new') as c_new,
             count(*) filter (where w.status = 'missing_info_requested') as c_missing_info_requested,
             count(*) filter (where w.status = 'supplied') as c_supplied,
             count(*) filter (where w.status = 'export_ready') as c_export_ready
           from public.applicant_office_workflow w
           join public.applicants a on a.id = w.applicant_id
           join public.applicant_profiles p on p.applicant_id = a.id
           where a.status = 'submitted'
             and p.branch = 'Mannheim'`,
        );
        await snapshotClient.query("commit");
        const row = rpcResult.rows[0];
        const refRow = reference.rows[0];
        return {
          rpc: {
            new: Number(row.count_new),
            missing_info_requested: Number(row.count_missing_info_requested),
            supplied: Number(row.count_supplied),
            export_ready: Number(row.count_export_ready),
          },
          reference: {
            new: Number(refRow.c_new),
            missing_info_requested: Number(refRow.c_missing_info_requested),
            supplied: Number(refRow.c_supplied),
            export_ready: Number(refRow.c_export_ready),
          },
        };
      } finally {
        snapshotClient.release();
      }
    }

    test("all four counts match an independently-computed SQL aggregate, in one atomic snapshot", async () => {
      // Creates at least one row in every bucket first, so this isn't
      // just comparing two zeros.
      await submittedApplicant();
      const { applicantId: sMissingInfo } = await submittedApplicant();
      expectRpcSuccess(await transition(sMissingInfo, "missing_info_requested", "x"));
      const { applicantId: sSupplied } = await submittedApplicant();
      expectRpcSuccess(await transition(sSupplied, "missing_info_requested", "x"));
      expectRpcSuccess(await transition(sSupplied, "supplied"));
      const { applicantId: sExportReady } = await submittedApplicant(true);
      expectRpcSuccess(await transition(sExportReady, "export_ready"));

      const { rpc, reference } = await snapshotCompare();
      expect(rpc).toEqual(reference);
    });

    test("an archived applicant's workflow row is excluded from counts (verified via atomic snapshot)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      const { rpc, reference } = await snapshotCompare();
      expect(rpc).toEqual(reference);
    });

    test("an exported applicant is not counted in any of the four bucket counts", async () => {
      const { applicantId } = await exportedApplicant();

      const { rpc, reference } = await snapshotCompare();
      expect(rpc).toEqual(reference);
      // Sanity: the reference query itself has no 'exported' bucket, so
      // this applicant must not have inflated export_ready either.
      const summary = await dashboardSummary();
      expect(summary.export_ready_applicants.some((i) => i.applicant_id === applicantId)).toBe(false);
    });
  });

  describe("Neu eingereicht — recently_submitted", () => {
    test("a submitted applicant appears with the correct fields", async () => {
      const { applicantId } = await submittedApplicant();

      const summary = await dashboardSummary();
      const item = summary.recently_submitted.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.workflow_status).toBe("new");
      expect(item!.submitted_at).not.toBeNull();
    });

    test("a more recently submitted applicant is ordered before an earlier one", async () => {
      const { applicantId: earlier } = await submittedApplicant();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const { applicantId: later } = await submittedApplicant();

      const summary = await dashboardSummary();
      const earlierIndex = summary.recently_submitted.findIndex((i) => i.applicant_id === earlier);
      const laterIndex = summary.recently_submitted.findIndex((i) => i.applicant_id === later);
      // Both may fall outside the top-10 cap under heavy concurrent test
      // load; only assert ordering when both are actually present.
      if (earlierIndex !== -1 && laterIndex !== -1) {
        expect(laterIndex).toBeLessThan(earlierIndex);
      }
    });

    test("an archived applicant is excluded from recently_submitted", async () => {
      const { applicantId } = await submittedApplicant();
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      const summary = await dashboardSummary();
      expect(summary.recently_submitted.some((i) => i.applicant_id === applicantId)).toBe(false);
    });
  });

  describe("Exportbereit — export_ready_applicants", () => {
    test("an export_ready applicant appears with the correct fields", async () => {
      const { applicantId } = await submittedApplicant(true);
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const summary = await dashboardSummary();
      const item = summary.export_ready_applicants.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.export_ready_at).not.toBeNull();
    });

    test("a supplied (not yet export_ready) applicant does not appear", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));
      expectRpcSuccess(await transition(applicantId, "supplied"));

      const summary = await dashboardSummary();
      expect(summary.export_ready_applicants.some((i) => i.applicant_id === applicantId)).toBe(false);
    });

    test("an exported applicant no longer appears as export_ready", async () => {
      const { applicantId } = await exportedApplicant();

      const summary = await dashboardSummary();
      expect(summary.export_ready_applicants.some((i) => i.applicant_id === applicantId)).toBe(false);
    });
  });

  describe("Exportiert — exported_applicants", () => {
    test("an exported applicant appears with the correct fields", async () => {
      const { applicantId } = await exportedApplicant();

      const summary = await dashboardSummary();
      const item = summary.exported_applicants.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.exported_at).not.toBeNull();
    });

    test("an export_ready (not yet exported) applicant does not appear", async () => {
      const { applicantId } = await submittedApplicant(true);
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const summary = await dashboardSummary();
      expect(summary.exported_applicants.some((i) => i.applicant_id === applicantId)).toBe(false);
    });

    test("re-exporting an already-exported applicant keeps it in exported_applicants exactly once", async () => {
      const { applicantId } = await exportedApplicant();
      expectRpcSuccess(
        await client.rpc("office_record_applicant_export", {
          p_applicant_id: applicantId,
          p_office_user_id: officeUserId,
          p_generated_filename: "x-2.zip",
          p_office_branch: "Mannheim",
        }),
      );

      const summary = await dashboardSummary();
      const matches = summary.exported_applicants.filter((i) => i.applicant_id === applicantId);
      expect(matches).toHaveLength(1);
    });
  });

  describe("response shape", () => {
    test("returns exactly one row with exactly the expected column set", async () => {
      const summary = await dashboardSummary();
      expect(Object.keys(summary).sort()).toEqual(
        [
          "count_new",
          "count_missing_info_requested",
          "count_supplied",
          "count_export_ready",
          "recently_submitted",
          "export_ready_applicants",
          "exported_applicants",
        ].sort(),
      );
    });

    test("the three list fields are always arrays, never null", async () => {
      const summary = await dashboardSummary();
      expect(Array.isArray(summary.recently_submitted)).toBe(true);
      expect(Array.isArray(summary.export_ready_applicants)).toBe(true);
      expect(Array.isArray(summary.exported_applicants)).toBe(true);
    });

    test("no storage_path, iban, or tax_id anywhere in the response", async () => {
      const { applicantId } = await exportedApplicant();
      void applicantId;

      const summary = await dashboardSummary();
      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain("storage_path");
      expect(serialized.toLowerCase()).not.toContain("iban");
      expect(serialized.toLowerCase()).not.toContain("tax_id");
    });
  });

  describe("office_list_applicants — workflow_status filter (text[])", () => {
    test("filtering by a single workflow_status returns only matching applicants", async () => {
      const { applicantId: matching } = await submittedApplicant();
      expectRpcSuccess(await transition(matching, "missing_info_requested", "x"));
      const { applicantId: nonMatching } = await submittedApplicant();

      const result = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_workflow_status: ["missing_info_requested"],
          p_page_size: 100,
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const ids = result[0].items.map((i) => i.applicant_id);
      expect(ids).toContain(matching);
      expect(ids).not.toContain(nonMatching);
      for (const item of result[0].items) {
        expect(item.workflow_status).toBe("missing_info_requested");
      }
    });

    test("filtering by multiple workflow_status values ORs them together (the 'In Nachreichung' KPI card's own use case)", async () => {
      const { applicantId: missingInfo } = await submittedApplicant();
      expectRpcSuccess(await transition(missingInfo, "missing_info_requested", "x"));
      const { applicantId: supplied } = await submittedApplicant();
      expectRpcSuccess(await transition(supplied, "missing_info_requested", "x"));
      expectRpcSuccess(await transition(supplied, "supplied"));
      const { applicantId: notMatching } = await submittedApplicant();

      const result = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_workflow_status: ["missing_info_requested", "supplied"],
          p_page_size: 100,
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const ids = result[0].items.map((i) => i.applicant_id);
      expect(ids).toContain(missingInfo);
      expect(ids).toContain(supplied);
      expect(ids).not.toContain(notMatching);
    });

    test("an invalid workflow_status value is rejected with P0004", async () => {
      const result = await client.rpc("office_list_applicants", {
        p_workflow_status: ["not_a_real_status"],
        p_office_branch: "Mannheim",
      });
      expectRpcError(result, "P0004");
    });

    test("workflow_status combines with an existing filter (status)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));

      const result = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_status: "submitted",
          p_workflow_status: ["missing_info_requested"],
          p_page_size: 100,
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string }[] }[];
      expect(result[0].items.some((i) => i.applicant_id === applicantId)).toBe(true);
    });

    test("'exported' is a valid filter value and matches an exported applicant", async () => {
      const { applicantId } = await exportedApplicant();

      const result = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_workflow_status: ["exported"],
          p_page_size: 100,
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string }[] }[];
      expect(result[0].items.some((i) => i.applicant_id === applicantId)).toBe(true);
    });
  });
});
