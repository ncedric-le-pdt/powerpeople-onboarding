import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type DashboardRow = {
  count_submitted: number;
  count_in_review: number;
  count_clarification_required: number;
  count_applicant_corrected: number;
  count_approved: number;
  count_export_ready: number;
  attention_items: {
    applicant_id: string;
    first_name: string | null;
    last_name: string | null;
    reason: string;
    occurred_at: string;
    document_type: string | null;
    detail: string | null;
  }[];
  recently_submitted: {
    applicant_id: string;
    first_name: string | null;
    last_name: string | null;
    submitted_at: string;
    workflow_status: string | null;
  }[];
  export_ready_applicants: { applicant_id: string; first_name: string | null; last_name: string | null; export_ready_at: string }[];
};

// office_get_dashboard_summary aggregates across *every* submitted
// applicant globally — unlike office_list_applicants' own tests, there
// is no p_search-style scoping parameter to isolate one test's synthetic
// data from another concurrently-running test file's. Count assertions
// below are therefore delta-based (before/after around exactly the rows
// this test itself creates) rather than exact-absolute-value, and list
// assertions check membership/field-correctness for this test's own
// applicant_id rather than exact array equality — both are robust to
// whatever else is concurrently alive in the shared local database.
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

  async function submittedApplicant(): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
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
    });
  }

  async function dashboardSummary(): Promise<DashboardRow> {
    const rows = expectRpcSuccess(await client.rpc("office_get_dashboard_summary")) as DashboardRow[];
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  /**
   * An in_progress applicant with one uploaded, reviewable
   * identity_document — deliberately *not* submitted. The
   * document_rejected attention rule includes in_progress applicants
   * (Office's document-review RPCs never check applicant status, only
   * document status — see the migration's own comment), and document
   * upload/replace RPCs require status = 'in_progress' regardless, so
   * this fixture never submits at all, matching
   * office-document-review.test.ts's own equivalent helper.
   */
  async function applicantWithUploadedDocument(): Promise<{ applicantId: string; documentId: string; requirementId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "identity_document");
    const requirementId = reqs![0].id as string;

    const fixture = tinyPngFixture();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id }),
    );

    return { applicantId, documentId: prep.document_id, requirementId };
  }

  describe("workflow-state counts", () => {
    // office_get_dashboard_summary deliberately has no scoping parameter
    // (it's a fixed, global overview by design — see the migration's own
    // header comment) — unlike office_list_applicants' own tests, which
    // isolate themselves with a unique p_search marker, there is no way
    // to isolate this test's own synthetic data from whatever else is
    // concurrently alive in the shared local database while the full
    // integration suite runs multiple files in parallel.
    //
    // A before/after temporal delta was tried here first and reliably
    // flaked under a full concurrent `npm run test:integration` run —
    // not from a timing coincidence, but because 'submitted' specifically
    // is the single highest-churn bucket in this entire test suite
    // (nearly every other integration file creates and then deletes a
    // 'submitted' applicant via submit_applicant_onboarding), so a
    // concurrently-running file's own tracker cleanup can delete a
    // 'submitted' row in the same instant this test adds one, netting to
    // a delta of 0. No before/after comparison across two points in time
    // can be made robust against that — only a single, atomic snapshot
    // can.
    //
    // Comparing the RPC's counts against an independently-written SQL
    // aggregate over the *same* instant sidesteps the whole class of
    // problem: both queries run on the same connection inside one
    // REPEATABLE READ transaction, which gives them an identical
    // database snapshot as of the transaction's start — Postgres MVCC
    // guarantees no concurrently-committing transaction can be visible to
    // one query and not the other, regardless of how much else is
    // concurrently alive. This is what actually proves the counts CTE's
    // logic is implemented correctly, including its archived/completed
    // exclusion — a stronger, not weaker, guarantee than a flaky "at
    // least N" delta would have given. Every attention_items/
    // recently_submitted/export_ready_applicants test elsewhere in this
    // file additionally asserts exact per-applicant membership, which has
    // no concurrency exposure of its own (a known applicant_id is either
    // present with the right fields or it isn't, regardless of anything
    // else concurrently alive).
    //
    // Note: bigint columns come back from node-postgres as strings by
    // default (to avoid precision loss for very large values) — each
    // count is wrapped in Number() before comparison, matching
    // dashboard-service.ts's own handling of the exact same RPC shape.
    async function snapshotCompare(): Promise<{
      rpc: Record<string, number>;
      reference: Record<string, number>;
    }> {
      const snapshotClient = await dbPool.connect();
      try {
        await snapshotClient.query("begin isolation level repeatable read");
        const rpcResult = await snapshotClient.query("select * from public.office_get_dashboard_summary()");
        const reference = await snapshotClient.query(
          `select
             count(*) filter (where w.status = 'submitted') as c_submitted,
             count(*) filter (where w.status = 'in_review') as c_in_review,
             count(*) filter (where w.status = 'clarification_required') as c_clarification_required,
             count(*) filter (where w.status = 'applicant_corrected') as c_applicant_corrected,
             count(*) filter (where w.status = 'approved') as c_approved,
             count(*) filter (where w.status = 'export_ready') as c_export_ready
           from public.applicant_office_workflow w
           join public.applicants a on a.id = w.applicant_id
           where a.status = 'submitted'`,
        );
        await snapshotClient.query("commit");
        const row = rpcResult.rows[0];
        const refRow = reference.rows[0];
        return {
          rpc: {
            submitted: Number(row.count_submitted),
            in_review: Number(row.count_in_review),
            clarification_required: Number(row.count_clarification_required),
            applicant_corrected: Number(row.count_applicant_corrected),
            approved: Number(row.count_approved),
            export_ready: Number(row.count_export_ready),
          },
          reference: {
            submitted: Number(refRow.c_submitted),
            in_review: Number(refRow.c_in_review),
            clarification_required: Number(refRow.c_clarification_required),
            applicant_corrected: Number(refRow.c_applicant_corrected),
            approved: Number(refRow.c_approved),
            export_ready: Number(refRow.c_export_ready),
          },
        };
      } finally {
        snapshotClient.release();
      }
    }

    test("all six counts match an independently-computed SQL aggregate, in one atomic snapshot", async () => {
      // Creates at least one row in every bucket first, so this isn't
      // just comparing two zeros.
      await submittedApplicant();
      const { applicantId: sInReview } = await submittedApplicant();
      expectRpcSuccess(await transition(sInReview, "in_review"));
      const { applicantId: sClarification } = await submittedApplicant();
      expectRpcSuccess(await transition(sClarification, "in_review"));
      expectRpcSuccess(await transition(sClarification, "clarification_required", "x"));
      const { applicantId: sCorrected } = await submittedApplicant();
      expectRpcSuccess(await transition(sCorrected, "in_review"));
      expectRpcSuccess(await transition(sCorrected, "clarification_required", "x"));
      expectRpcSuccess(await transition(sCorrected, "applicant_corrected"));
      const { applicantId: sApproved } = await submittedApplicant();
      expectRpcSuccess(await transition(sApproved, "in_review"));
      expectRpcSuccess(await transition(sApproved, "approved"));
      const { applicantId: sExportReady } = await submittedApplicant();
      expectRpcSuccess(await transition(sExportReady, "in_review"));
      expectRpcSuccess(await transition(sExportReady, "approved"));
      expectRpcSuccess(await transition(sExportReady, "export_ready"));

      const { rpc, reference } = await snapshotCompare();
      expect(rpc).toEqual(reference);
    });

    test("an archived applicant's workflow row is excluded from counts (verified via atomic snapshot)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      const { rpc, reference } = await snapshotCompare();
      expect(rpc).toEqual(reference);
    });
  });

  describe("Benötigt Aufmerksamkeit — attention_items", () => {
    test("a freshly submitted applicant appears with reason 'submitted'", async () => {
      const { applicantId } = await submittedApplicant();

      const summary = await dashboardSummary();
      const item = summary.attention_items.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.reason).toBe("submitted");
      expect(item!.document_type).toBeNull();
    });

    test("in_review is not an attention reason", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      const summary = await dashboardSummary();
      expect(summary.attention_items.some((i) => i.applicant_id === applicantId)).toBe(false);
    });

    test("clarification_required appears with the clarification reason as detail", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "Bitte Ausweis nachreichen"));

      const summary = await dashboardSummary();
      const item = summary.attention_items.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.reason).toBe("clarification_required");
      expect(item!.detail).toBe("Bitte Ausweis nachreichen");
    });

    test("applicant_corrected appears in attention_items", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "x"));
      expectRpcSuccess(await transition(applicantId, "applicant_corrected"));

      const summary = await dashboardSummary();
      const item = summary.attention_items.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.reason).toBe("applicant_corrected");
    });

    test("a rejected current document appears with reason 'document_rejected', document_type, and the rejection reason as detail", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf",
        }),
      );

      const summary = await dashboardSummary();
      const item = summary.attention_items.find(
        (i) => i.applicant_id === applicantId && i.reason === "document_rejected",
      );
      expect(item).toBeDefined();
      expect(item!.document_type).toBe("identity_document");
      expect(item!.detail).toBe("Bild ist unscharf");
    });

    test("a superseded (replaced) rejected document is excluded", async () => {
      const { applicantId, documentId, requirementId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf",
        }),
      );

      const fixture = tinyPngFixture();
      const prep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: "replacement.png",
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: documentId,
        }),
      )[0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(client, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      expectRpcSuccess(
        await client.rpc("confirm_document_replacement", {
          p_applicant_id: applicantId,
          p_new_document_id: prep.document_id,
          p_replaced_document_id: documentId,
        }),
      );

      const summary = await dashboardSummary();
      expect(
        summary.attention_items.some((i) => i.applicant_id === applicantId && i.reason === "document_rejected"),
      ).toBe(false);
    });

    test("an archived applicant's attention items are excluded", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "x"));

      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      const summary = await dashboardSummary();
      expect(summary.attention_items.some((i) => i.applicant_id === applicantId)).toBe(false);
    });

    test("a rejected document on a still in_progress applicant appears — document_rejected does not require 'submitted'", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "x",
        }),
      );

      const summary = await dashboardSummary();
      expect(
        summary.attention_items.some((i) => i.applicant_id === applicantId && i.reason === "document_rejected"),
      ).toBe(true);
    });

    test("a rejected document on an archived applicant is excluded", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "x",
        }),
      );
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      const summary = await dashboardSummary();
      expect(
        summary.attention_items.some((i) => i.applicant_id === applicantId && i.reason === "document_rejected"),
      ).toBe(false);
    });

    test("attention items are prioritized: document_rejected before clarification_required before applicant_corrected before submitted", async () => {
      const { applicantId: rejectedApplicant, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: rejectedApplicant,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "x",
        }),
      );

      const { applicantId: clarificationApplicant } = await submittedApplicant();
      expectRpcSuccess(await transition(clarificationApplicant, "in_review"));
      expectRpcSuccess(await transition(clarificationApplicant, "clarification_required", "x"));

      const { applicantId: submittedOnlyApplicant } = await submittedApplicant();

      const summary = await dashboardSummary();
      const indexOf = (id: string) => summary.attention_items.findIndex((i) => i.applicant_id === id);

      const rejectedIndex = indexOf(rejectedApplicant);
      const clarificationIndex = indexOf(clarificationApplicant);
      const submittedIndex = indexOf(submittedOnlyApplicant);
      expect(rejectedIndex).toBeGreaterThanOrEqual(0);
      expect(clarificationIndex).toBeGreaterThanOrEqual(0);
      expect(submittedIndex).toBeGreaterThanOrEqual(0);
      expect(rejectedIndex).toBeLessThan(clarificationIndex);
      expect(clarificationIndex).toBeLessThan(submittedIndex);
    });
  });

  describe("Zuletzt eingereicht — recently_submitted", () => {
    test("a submitted applicant appears with the correct fields", async () => {
      const { applicantId } = await submittedApplicant();

      const summary = await dashboardSummary();
      const item = summary.recently_submitted.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.workflow_status).toBe("submitted");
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
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "approved"));
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const summary = await dashboardSummary();
      const item = summary.export_ready_applicants.find((i) => i.applicant_id === applicantId);
      expect(item).toBeDefined();
      expect(item!.export_ready_at).not.toBeNull();
    });

    test("an approved (not yet export_ready) applicant does not appear", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "approved"));

      const summary = await dashboardSummary();
      expect(summary.export_ready_applicants.some((i) => i.applicant_id === applicantId)).toBe(false);
    });
  });

  describe("response shape", () => {
    test("returns exactly one row with exactly the expected column set", async () => {
      const summary = await dashboardSummary();
      expect(Object.keys(summary).sort()).toEqual(
        [
          "count_submitted",
          "count_in_review",
          "count_clarification_required",
          "count_applicant_corrected",
          "count_approved",
          "count_export_ready",
          "attention_items",
          "recently_submitted",
          "export_ready_applicants",
        ].sort(),
      );
    });

    test("the three list fields are always arrays, never null", async () => {
      const summary = await dashboardSummary();
      expect(Array.isArray(summary.attention_items)).toBe(true);
      expect(Array.isArray(summary.recently_submitted)).toBe(true);
      expect(Array.isArray(summary.export_ready_applicants)).toBe(true);
    });

    test("no storage_path, iban, or tax_id anywhere in the response", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "approved"));
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const summary = await dashboardSummary();
      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain("storage_path");
      expect(serialized.toLowerCase()).not.toContain("iban");
      expect(serialized.toLowerCase()).not.toContain("tax_id");
    });
  });

  describe("office_list_applicants — workflow_status filter", () => {
    test("filtering by workflow_status returns only matching applicants", async () => {
      const { applicantId: matching } = await submittedApplicant();
      expectRpcSuccess(await transition(matching, "in_review"));
      const { applicantId: nonMatching } = await submittedApplicant();

      const result = expectRpcSuccess(
        await client.rpc("office_list_applicants", { p_workflow_status: "in_review", p_page_size: 100 }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const ids = result[0].items.map((i) => i.applicant_id);
      expect(ids).toContain(matching);
      expect(ids).not.toContain(nonMatching);
      for (const item of result[0].items) {
        expect(item.workflow_status).toBe("in_review");
      }
    });

    test("an invalid workflow_status value is rejected with P0004", async () => {
      const result = await client.rpc("office_list_applicants", { p_workflow_status: "not_a_real_status" });
      expectRpcError(result, "P0004");
    });

    test("workflow_status combines with an existing filter (status)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      const result = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_status: "submitted",
          p_workflow_status: "in_review",
          p_page_size: 100,
        }),
      ) as { items: { applicant_id: string }[] }[];
      expect(result[0].items.some((i) => i.applicant_id === applicantId)).toBe(true);
    });
  });
});
