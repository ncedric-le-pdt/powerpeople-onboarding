import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeEuApplicantProfile } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

describe.skipIf(!hasIsolatedTestEnvironment)("Office applicant review workflow", () => {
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

  /** A fully-submitted EU applicant — status='submitted', workflow row already created by submit_applicant_onboarding itself. */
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

  async function transition(
    applicantId: string,
    targetStatus: string,
    clarificationReason: string | null = null,
  ) {
    return client.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: targetStatus,
      p_office_user_id: officeUserId,
      p_clarification_reason: clarificationReason,
    });
  }

  describe("workflow initialization at submission (submit_applicant_onboarding)", () => {
    test("submitting an applicant creates a workflow row at 'submitted' and one opening event with no actor", async () => {
      const { applicantId } = await submittedApplicant();

      const { data: workflowRow } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason, last_changed_by")
        .eq("applicant_id", applicantId)
        .single();
      expect(workflowRow!.status).toBe("submitted");
      expect(workflowRow!.clarification_reason).toBeNull();
      expect(workflowRow!.last_changed_by).toBeNull();

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("from_status, to_status, changed_by, reason")
        .eq("applicant_id", applicantId);
      expect(events).toHaveLength(1);
      expect(events![0].from_status).toBeNull();
      expect(events![0].to_status).toBe("submitted");
      expect(events![0].changed_by).toBeNull();
      expect(events![0].reason).toBeNull();
    });

    test("an applicant still in_progress has no workflow row", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);

      const { data: workflowRow } = await client
        .from("applicant_office_workflow")
        .select("applicant_id")
        .eq("applicant_id", applicantId)
        .maybeSingle();
      expect(workflowRow).toBeNull();
    });

    test("resubmitting an already-submitted applicant (idempotent) does not create a duplicate workflow row or event", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "v1",
        }),
      );

      const { data: workflowRows } = await client
        .from("applicant_office_workflow")
        .select("applicant_id")
        .eq("applicant_id", applicantId);
      expect(workflowRows).toHaveLength(1);

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("id")
        .eq("applicant_id", applicantId);
      expect(events).toHaveLength(1);
    });
  });

  describe("office_transition_applicant_workflow — allowed transitions", () => {
    test("submitted -> in_review records status, actor, and an event", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcSuccess(await transition(applicantId, "in_review"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, last_changed_by, updated_at")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("in_review");
      expect(row!.last_changed_by).toBe(officeUserId);
      expect(row!.updated_at).not.toBeNull();

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("from_status, to_status, changed_by")
        .eq("applicant_id", applicantId)
        .order("created_at", { ascending: true });
      expect(events).toHaveLength(2);
      expect(events![1].from_status).toBe("submitted");
      expect(events![1].to_status).toBe("in_review");
      expect(events![1].changed_by).toBe(officeUserId);
    });

    test("in_review -> clarification_required requires and stores a trimmed reason", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcSuccess(await transition(applicantId, "clarification_required", "  Bitte Ausweis nachreichen  "));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("clarification_required");
      expect(row!.clarification_reason).toBe("Bitte Ausweis nachreichen");

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("reason")
        .eq("applicant_id", applicantId)
        .order("created_at", { ascending: true });
      expect(events!.at(-1)!.reason).toBe("Bitte Ausweis nachreichen");
    });

    test("clarification_required -> applicant_corrected (manual Office confirmation) preserves the original clarification reason", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "Bitte Ausweis nachreichen"));

      expectRpcSuccess(await transition(applicantId, "applicant_corrected"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("applicant_corrected");
      // Deliberately not cleared — stays as context (see the migration's own comment).
      expect(row!.clarification_reason).toBe("Bitte Ausweis nachreichen");
    });

    test("applicant_corrected -> in_review", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "x"));
      expectRpcSuccess(await transition(applicantId, "applicant_corrected"));

      expectRpcSuccess(await transition(applicantId, "in_review"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("in_review");
    });

    test("in_review -> approved", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcSuccess(await transition(applicantId, "approved"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("approved");
    });

    test("approved -> export_ready", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "approved"));

      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("export_ready");
    });
  });

  describe("office_transition_applicant_workflow — forbidden transitions", () => {
    test("submitted -> approved is rejected (P0003)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await transition(applicantId, "approved"), "P0003");
    });

    test("submitted -> export_ready is rejected (P0003)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await transition(applicantId, "export_ready"), "P0003");
    });

    test("clarification_required -> approved is rejected (P0003)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "x"));

      expectRpcError(await transition(applicantId, "approved"), "P0003");
    });

    test("approved -> in_review is rejected (P0003)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "approved"));

      expectRpcError(await transition(applicantId, "in_review"), "P0003");
    });

    test("export_ready -> in_review is rejected (P0003) — terminal state", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "approved"));
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      expectRpcError(await transition(applicantId, "in_review"), "P0003");
    });

    test("in_review -> applicant_corrected is rejected (P0003) — cannot skip clarification_required", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcError(await transition(applicantId, "applicant_corrected"), "P0003");
    });

    test("repeating an already-applied transition is rejected (P0003), not treated as idempotent", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcError(await transition(applicantId, "in_review"), "P0003");
    });
  });

  describe("office_transition_applicant_workflow — eligibility and validation", () => {
    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(await transition(ZERO_UUID, "in_review"), "P0002");
    });

    test("an applicant still in_progress is rejected with P0003 (no active review state)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);

      expectRpcError(await transition(applicantId, "in_review"), "P0003");
    });

    test("an archived applicant is rejected with P0003 — excluded from active workflow", async () => {
      const { applicantId } = await submittedApplicant();
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      expectRpcError(await transition(applicantId, "in_review"), "P0003");
    });

    test("an invalid target status is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await transition(applicantId, "not_a_real_status"), "P0004");
    });

    test("clarification_required with a missing reason is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcError(await transition(applicantId, "clarification_required", null), "P0004");
    });

    test("clarification_required with a whitespace-only reason is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcError(await transition(applicantId, "clarification_required", "   "), "P0004");
    });

    test("a clarification reason over 2000 characters is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcError(await transition(applicantId, "clarification_required", "x".repeat(2001)), "P0004");
    });

    test("a clarification reason at exactly 2000 characters is accepted", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      expectRpcSuccess(await transition(applicantId, "clarification_required", "x".repeat(2000)));
    });

    test("concurrent transition attempts: exactly one of two simultaneous calls succeeds", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      const [first, second] = await Promise.all([
        transition(applicantId, "approved"),
        transition(applicantId, "approved"),
      ]);
      const results = [first, second];
      const succeeded = results.filter((r) => r.error === null);
      const failed = results.filter((r) => r.error !== null);
      expect(succeeded).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(failed[0].error!.code).toBe("P0003");

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("approved");
    });
  });

  describe("office_get_applicant_workflow", () => {
    test("returns the current workflow state for a submitted applicant", async () => {
      const { applicantId } = await submittedApplicant();

      const rows = expectRpcSuccess(await client.rpc("office_get_applicant_workflow", { p_applicant_id: applicantId }));
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("submitted");
    });

    test("returns no rows for an applicant still in_progress", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);

      const rows = expectRpcSuccess(await client.rpc("office_get_applicant_workflow", { p_applicant_id: applicantId }));
      expect(rows).toEqual([]);
    });

    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(await client.rpc("office_get_applicant_workflow", { p_applicant_id: ZERO_UUID }), "P0002");
    });
  });

  describe("office_get_applicant_workflow_history", () => {
    test("returns every transition in chronological order", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));
      expectRpcSuccess(await transition(applicantId, "clarification_required", "Bitte Ausweis nachreichen"));
      expectRpcSuccess(await transition(applicantId, "applicant_corrected"));

      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow_history", { p_applicant_id: applicantId }),
      ) as { from_status: string | null; to_status: string; reason: string | null }[];

      expect(history).toHaveLength(4);
      expect(history.map((e) => e.to_status)).toEqual([
        "submitted",
        "in_review",
        "clarification_required",
        "applicant_corrected",
      ]);
      expect(history[0].from_status).toBeNull();
      expect(history[2].reason).toBe("Bitte Ausweis nachreichen");
    });

    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(
        await client.rpc("office_get_applicant_workflow_history", { p_applicant_id: ZERO_UUID }),
        "P0002",
      );
    });
  });

  describe("office_list_applicants — workflow_status column", () => {
    test("a submitted applicant's workflow_status reflects the current workflow state", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "in_review"));

      const rows = expectRpcSuccess(
        await client.rpc("office_list_applicants", { p_search: null, p_status: "submitted" }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const item = rows[0].items.find((i) => i.applicant_id === applicantId);
      expect(item!.workflow_status).toBe("in_review");
    });

    test("an in_progress applicant's workflow_status is null", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);

      const rows = expectRpcSuccess(
        await client.rpc("office_list_applicants", { p_search: null, p_status: "in_progress" }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const item = rows[0].items.find((i) => i.applicant_id === applicantId);
      expect(item!.workflow_status).toBeNull();
    });
  });
});
