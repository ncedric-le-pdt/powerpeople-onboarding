import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  completeEuApplicantProfile,
  saveValidPersonalData,
  uploadRequiredDocumentsForTest,
  officeVerifyDocumentsForTest,
  verifyRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

// UX refinement ticket, Change 5: the workflow was simplified from six
// states (submitted/in_review/clarification_required/applicant_corrected/
// approved/export_ready) to four (new/missing_info_requested/supplied/
// export_ready), with five edges instead of six:
//   new -> missing_info_requested | export_ready
//   missing_info_requested -> supplied
//   supplied -> missing_info_requested | export_ready
// 'new' is never a client-requested transition target, same as
// 'submitted' before it.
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

  /**
   * A fully-submitted EU applicant — status='submitted', workflow row
   * already created by submit_applicant_onboarding itself.
   *
   * `beforeSubmit`, when supplied, runs after the profile is complete but
   * BEFORE submission — document upload/confirm (prepare_document_upload/
   * confirm_document_upload) requires applicants.status = 'in_progress'
   * and would otherwise reject with "applicant is not in progress" once
   * submitted. Office-side actions (office_verify_applicant_document/
   * office_reject_applicant_document) have no such restriction and may
   * run either inside this hook or after this function returns.
   */
  async function submittedApplicant(beforeSubmit?: (applicantId: string) => Promise<void>): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    if (beforeSubmit) {
      await beforeSubmit(applicantId);
    }
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        // submit_applicant_onboarding requires this true whenever the
        // applicant already has an active (uploaded/verified/rejected)
        // document at submission time — true exactly when beforeSubmit
        // uploaded one, false otherwise (an applicant with zero
        // documents has nothing to confirm).
        p_document_authenticity_confirmed: beforeSubmit !== undefined,
        p_privacy_notice_version: "v1",
      }),
    );
    return { applicantId };
  }

  /** Uploads+confirms (pre-submission) and office-verifies every required document — see verifyRequiredDocumentsForTest. */
  function withRequiredDocuments(applicantId: string): Promise<void> {
    return verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker);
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
      p_office_branch: "Mannheim",
    });
  }

  describe("workflow initialization at submission (submit_applicant_onboarding)", () => {
    test("submitting an applicant creates a workflow row at 'new' and one opening event with no actor", async () => {
      const { applicantId } = await submittedApplicant();

      const { data: workflowRow } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason, last_changed_by")
        .eq("applicant_id", applicantId)
        .single();
      expect(workflowRow!.status).toBe("new");
      expect(workflowRow!.clarification_reason).toBeNull();
      expect(workflowRow!.last_changed_by).toBeNull();

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("from_status, to_status, changed_by, reason")
        .eq("applicant_id", applicantId);
      expect(events).toHaveLength(1);
      expect(events![0].from_status).toBeNull();
      expect(events![0].to_status).toBe("new");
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
    test("new -> missing_info_requested records status, actor, and an event", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "Bitte Steuer-ID nachreichen"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, last_changed_by, updated_at")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("missing_info_requested");
      expect(row!.last_changed_by).toBe(officeUserId);
      expect(row!.updated_at).not.toBeNull();

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("from_status, to_status, changed_by")
        .eq("applicant_id", applicantId)
        .order("created_at", { ascending: true });
      expect(events).toHaveLength(2);
      expect(events![1].from_status).toBe("new");
      expect(events![1].to_status).toBe("missing_info_requested");
      expect(events![1].changed_by).toBe(officeUserId);
    });

    test("new -> missing_info_requested requires and stores a trimmed reason", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "  Bitte Steuer-ID nachreichen  "));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("missing_info_requested");
      expect(row!.clarification_reason).toBe("Bitte Steuer-ID nachreichen");

      const { data: events } = await client
        .from("applicant_workflow_events")
        .select("reason")
        .eq("applicant_id", applicantId)
        .order("created_at", { ascending: true });
      expect(events!.at(-1)!.reason).toBe("Bitte Steuer-ID nachreichen");
    });

    test("missing_info_requested -> supplied (manual Office confirmation) preserves the original clarification reason", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "Bitte Steuer-ID nachreichen"));

      expectRpcSuccess(await transition(applicantId, "supplied"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("supplied");
      // Deliberately not cleared — stays as context (see the migration's own comment).
      expect(row!.clarification_reason).toBe("Bitte Steuer-ID nachreichen");
    });

    test("supplied -> missing_info_requested (another correction required — loop back)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));
      expectRpcSuccess(await transition(applicantId, "supplied"));

      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "Noch etwas fehlt"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status, clarification_reason")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("missing_info_requested");
      expect(row!.clarification_reason).toBe("Noch etwas fehlt");
    });

    test("new -> export_ready directly (nothing missing)", async () => {
      const { applicantId } = await submittedApplicant(withRequiredDocuments);

      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("export_ready");
    });

    test("supplied -> export_ready", async () => {
      let uploaded: { documentId: string; documentType: string }[] = [];
      const { applicantId } = await submittedApplicant(async (id) => {
        uploaded = await uploadRequiredDocumentsForTest(client, id, tracker);
      });
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));
      expectRpcSuccess(await transition(applicantId, "supplied"));
      await officeVerifyDocumentsForTest(client, applicantId, uploaded.map((d) => d.documentId), officeUserId);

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
    test("new -> supplied is rejected (P0003) — cannot skip missing_info_requested", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await transition(applicantId, "supplied"), "P0003");
    });

    test("missing_info_requested -> export_ready is rejected (P0003)", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));

      expectRpcError(await transition(applicantId, "export_ready"), "P0003");
    });

    test("export_ready -> missing_info_requested is rejected (P0003) — terminal state", async () => {
      const { applicantId } = await submittedApplicant(withRequiredDocuments);
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      expectRpcError(await transition(applicantId, "missing_info_requested", "x"), "P0003");
    });

    test("export_ready -> supplied is rejected (P0003) — terminal state", async () => {
      const { applicantId } = await submittedApplicant(withRequiredDocuments);
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      expectRpcError(await transition(applicantId, "supplied"), "P0003");
    });

    test("repeating an already-applied transition is rejected (P0003), not treated as idempotent", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));

      expectRpcError(await transition(applicantId, "missing_info_requested", "x"), "P0003");
    });
  });

  describe("office_transition_applicant_workflow — Ticket T11 required-document gate (export_ready only)", () => {
    test("new -> export_ready is rejected with P0006 when a required document was never uploaded", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcError(await transition(applicantId, "export_ready"), "P0006");

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("new");
    });

    test("rejected with P0006 when a required document is uploaded but not yet verified", async () => {
      const { applicantId } = await submittedApplicant((id) => uploadRequiredDocumentsForTest(client, id, tracker).then(() => undefined));

      expectRpcError(await transition(applicantId, "export_ready"), "P0006");
    });

    test("rejected with P0006 when a required document is rejected (the exact Jasin-class production bug this ticket closes)", async () => {
      let uploaded: { documentId: string; documentType: string }[] = [];
      const { applicantId } = await submittedApplicant(async (id) => {
        uploaded = await uploadRequiredDocumentsForTest(client, id, tracker);
      });
      // Verify every required document EXCEPT infection_protection_instruction, which
      // is rejected instead — the exact shape of the production bug
      // this ticket closes (Jasin reached export_ready with a rejected
      // infection_protection_instruction while every other required document was fine).
      const identityDoc = uploaded.find((doc) => doc.documentType === "infection_protection_instruction")!;
      const otherRequiredDocIds = uploaded.filter((doc) => doc.documentType !== "infection_protection_instruction").map((doc) => doc.documentId);
      await officeVerifyDocumentsForTest(client, applicantId, otherRequiredDocIds, officeUserId);
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: identityDoc.documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Dokument ist nicht lesbar",
          p_office_branch: "Mannheim",
        }),
      );

      expectRpcError(await transition(applicantId, "export_ready"), "P0006");
    });

    test("succeeds once every required document is verified — an optional document left untouched does not block", async () => {
      const { applicantId } = await submittedApplicant(withRequiredDocuments);

      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const { data: row } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(row!.status).toBe("export_ready");
    });
  });

  describe("office_transition_applicant_workflow — eligibility and validation", () => {
    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(await transition(ZERO_UUID, "missing_info_requested", "x"), "P0002");
    });

    test("an applicant still in_progress is rejected with P0003 (no active review state)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);

      expectRpcError(await transition(applicantId, "missing_info_requested", "x"), "P0003");
    });

    test("an archived applicant is rejected with P0003 — excluded from active workflow", async () => {
      const { applicantId } = await submittedApplicant();
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

      expectRpcError(await transition(applicantId, "missing_info_requested", "x"), "P0003");
    });

    test("an invalid target status is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await transition(applicantId, "not_a_real_status"), "P0004");
    });

    test("'new' is rejected as a target with P0004 — never a client-requested transition", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await transition(applicantId, "new"), "P0004");
    });

    test("missing_info_requested with a missing reason is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcError(await transition(applicantId, "missing_info_requested", null), "P0004");
    });

    test("missing_info_requested with a whitespace-only reason is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcError(await transition(applicantId, "missing_info_requested", "   "), "P0004");
    });

    test("a clarification reason over 2000 characters is rejected with P0004", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcError(await transition(applicantId, "missing_info_requested", "x".repeat(2001)), "P0004");
    });

    test("a clarification reason at exactly 2000 characters is accepted", async () => {
      const { applicantId } = await submittedApplicant();

      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x".repeat(2000)));
    });

    test("concurrent transition attempts: exactly one of two simultaneous calls succeeds", async () => {
      const { applicantId } = await submittedApplicant(withRequiredDocuments);

      const [first, second] = await Promise.all([
        transition(applicantId, "export_ready"),
        transition(applicantId, "export_ready"),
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
      expect(row!.status).toBe("export_ready");
    });
  });

  describe("office_get_applicant_workflow", () => {
    test("returns the current workflow state for a submitted applicant", async () => {
      const { applicantId } = await submittedApplicant();

      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("new");
    });

    test("returns no rows for an applicant still in_progress", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      // office_get_applicant_workflow's existence check requires
      // applicant_profiles.branch to match p_office_branch — a bare
      // createSyntheticApplicant leaves branch null, so it must be set
      // first for this applicant to be found at all (with zero workflow rows).
      await saveValidPersonalData(client, applicantId);

      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      );
      expect(rows).toEqual([]);
    });

    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(
        await client.rpc("office_get_applicant_workflow", { p_applicant_id: ZERO_UUID, p_office_branch: "Mannheim" }),
        "P0002",
      );
    });
  });

  describe("office_get_applicant_workflow_history", () => {
    test("returns every transition in chronological order", async () => {
      let uploaded: { documentId: string; documentType: string }[] = [];
      const { applicantId } = await submittedApplicant(async (id) => {
        uploaded = await uploadRequiredDocumentsForTest(client, id, tracker);
      });
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "Bitte Steuer-ID nachreichen"));
      expectRpcSuccess(await transition(applicantId, "supplied"));
      await officeVerifyDocumentsForTest(client, applicantId, uploaded.map((d) => d.documentId), officeUserId);
      expectRpcSuccess(await transition(applicantId, "export_ready"));

      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow_history", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
      ) as { from_status: string | null; to_status: string; reason: string | null }[];

      expect(history).toHaveLength(4);
      expect(history.map((e) => e.to_status)).toEqual([
        "new",
        "missing_info_requested",
        "supplied",
        "export_ready",
      ]);
      expect(history[0].from_status).toBeNull();
      expect(history[1].reason).toBe("Bitte Steuer-ID nachreichen");
    });

    test("an unknown applicant id is rejected with P0002", async () => {
      expectRpcError(
        await client.rpc("office_get_applicant_workflow_history", {
          p_applicant_id: ZERO_UUID,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });
  });

  describe("office_list_applicants — workflow_status column", () => {
    test("a submitted applicant's workflow_status reflects the current workflow state", async () => {
      const { applicantId } = await submittedApplicant();
      expectRpcSuccess(await transition(applicantId, "missing_info_requested", "x"));

      const rows = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_search: null,
          p_status: "submitted",
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const item = rows[0].items.find((i) => i.applicant_id === applicantId);
      expect(item!.workflow_status).toBe("missing_info_requested");
    });

    test("an in_progress applicant's workflow_status is null", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      // office_list_applicants filters by applicant_profiles.branch —
      // a bare createSyntheticApplicant leaves it null, which would never
      // match p_office_branch: "Mannheim" below.
      await saveValidPersonalData(client, applicantId);

      const rows = expectRpcSuccess(
        await client.rpc("office_list_applicants", {
          p_search: null,
          p_status: "in_progress",
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string; workflow_status: string | null }[] }[];
      const item = rows[0].items.find((i) => i.applicant_id === applicantId);
      expect(item!.workflow_status).toBeNull();
    });
  });
});
