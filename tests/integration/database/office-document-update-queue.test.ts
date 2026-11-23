import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient, setApplicantWorkflowExportedForTest } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

// Dashboard "Aktualisierung" queue (office_get_document_update_queue,
// supabase/migrations/20261010090000_office_document_update_queue.sql):
// derived purely from #61/#69 rows — no workflow status involved.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const REJECTION_REASON = "Die Rückseite fehlt. Bitte beide Seiten hochladen.";
const DOC_TYPE = "infection_protection_instruction";

type RejectRow = {
  reminder_id: string | null;
  recipient_email: string | null;
  document_type: string;
  rejection_reason: string;
  should_notify: boolean;
};

describe.skipIf(!hasIsolatedTestEnvironment)("Office dashboard Aktualisierung queue", () => {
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
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function requirementIdFor(applicantId: string, documentType: string): Promise<string> {
    const { data } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", documentType)
      .single();
    return data!.id as string;
  }

  async function prepare(applicantId: string, requirementId: string, replacedDocumentId: string | null = null) {
    const fixture = tinyPngFixture();
    return client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: fixture.filename,
      p_mime_type: fixture.mimeType,
      p_file_size: fixture.fileSize,
      p_replaced_document_id: replacedDocumentId,
    });
  }

  async function uploadAndConfirm(applicantId: string, requirementId: string): Promise<string> {
    const prep = expectRpcSuccess(await prepare(applicantId, requirementId)) as {
      document_id: string;
      storage_path: string;
    }[];
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep[0].document_id }),
    );
    return prep[0].document_id;
  }

  /** Replaces a rejected document the way the applicant UI does. */
  async function replaceDocument(applicantId: string, requirementId: string, rejectedId: string): Promise<string> {
    const prep = expectRpcSuccess(await prepare(applicantId, requirementId, rejectedId)) as {
      document_id: string;
      storage_path: string;
    }[];
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_replacement", {
        p_applicant_id: applicantId,
        p_new_document_id: prep[0].document_id,
        p_replaced_document_id: rejectedId,
      }),
    );
    return prep[0].document_id;
  }

  /**
   * A submitted applicant with an uploaded (not yet reviewed) document.
   * Uploaded while still in progress, then submitted — exactly how a
   * document reaches Office review in production.
   */
  async function submittedWithUploadedDocument(): Promise<{
    applicantId: string;
    email: string;
    requirementId: string;
    documentId: string;
  }> {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    const requirementId = await requirementIdFor(applicantId, DOC_TYPE);
    const documentId = await uploadAndConfirm(applicantId, requirementId);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
    return { applicantId, email, requirementId, documentId };
  }

  function reject(applicantId: string, documentId: string, reason = REJECTION_REASON, branch = "Mannheim") {
    return client.rpc("office_reject_document_and_request_replacement", {
      p_applicant_id: applicantId,
      p_document_id: documentId,
      p_office_user_id: officeUserId,
      p_rejection_reason: reason,
      p_office_branch: branch,
    });
  }

  async function rejectOk(applicantId: string, documentId: string, reason?: string): Promise<RejectRow> {
    return (expectRpcSuccess(await reject(applicantId, documentId, reason)) as RejectRow[])[0];
  }

  async function finalize(reminderId: string, status: "sent" | "failed") {
    expectRpcSuccess(
      await client.rpc("finalize_document_rejection_notification", {
        p_reminder_id: reminderId,
        p_status: status,
        p_recovery_token_id: null,
      }),
    );
  }

  async function workflowStatus(applicantId: string): Promise<string> {
    const { rows } = await dbPool.query("select status from public.applicant_office_workflow where applicant_id = $1", [
      applicantId,
    ]);
    return rows[0].status;
  }

  type QueueRow = {
    applicant_id: string;
    needs_review: boolean;
    notification_failed: boolean;
    documents: { document_type: string; state: string; notification_failed: boolean }[];
  };

  async function queue(branch = "Mannheim"): Promise<QueueRow[]> {
    return expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: branch })) as QueueRow[];
  }

  async function entry(applicantId: string): Promise<QueueRow | undefined> {
    return (await queue()).find((row) => row.applicant_id === applicantId);
  }

  function verify(applicantId: string, documentId: string) {
    return client.rpc("office_verify_applicant_document", {
      p_office_branch: "Mannheim",
      p_applicant_id: applicantId,
      p_document_id: documentId,
      p_office_user_id: officeUserId,
    });
  }

  test("a normal submitted applicant with an unreviewed first upload is not listed", async () => {
    const { applicantId } = await submittedWithUploadedDocument();
    expect(await entry(applicantId)).toBeUndefined();
  });

  function setOutcome(applicantId: string, outcome = "nicht_angetreten") {
    return client.rpc("office_set_applicant_operational_outcome", {
      p_applicant_id: applicantId,
      p_outcome: outcome,
      p_reason: null,
      p_office_user_id: officeUserId,
      p_office_branch: "Mannheim",
    });
  }

  test("TASK3: an applicant with an operational outcome leaves the queue (waiting document and re-uploaded document), history stays intact", async () => {
    // Pending (waiting) document.
    const waiting = await submittedWithUploadedDocument();
    await rejectOk(waiting.applicantId, waiting.documentId);
    expect(await entry(waiting.applicantId)).toMatchObject({ needs_review: false });
    const remindersBefore = await dbPool.query("select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1", [waiting.applicantId]);

    expect((expectRpcSuccess(await setOutcome(waiting.applicantId)) as { outcome: string }[])[0].outcome).toBe("set");

    expect(await entry(waiting.applicantId)).toBeUndefined();
    const remindersAfter = await dbPool.query("select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1", [waiting.applicantId]);
    expect(remindersAfter.rows[0].n).toBe(remindersBefore.rows[0].n);

    // Re-uploaded document awaiting review.
    const resubmitted = await submittedWithUploadedDocument();
    await rejectOk(resubmitted.applicantId, resubmitted.documentId);
    await replaceDocument(resubmitted.applicantId, resubmitted.requirementId, resubmitted.documentId);
    expect(await entry(resubmitted.applicantId)).toMatchObject({ needs_review: true });
    expectRpcSuccess(await setOutcome(resubmitted.applicantId));
    expect(await entry(resubmitted.applicantId)).toBeUndefined();

    // Another applicant without an outcome is unaffected.
    const other = await submittedWithUploadedDocument();
    await rejectOk(other.applicantId, other.documentId);
    expect(await entry(other.applicantId)).toBeDefined();
  });

  test("TASK3: deliberate manual Office rejection/communication stays available for an applicant with an outcome", async () => {
    const { applicantId, documentId } = await submittedWithUploadedDocument();
    expectRpcSuccess(await setOutcome(applicantId));
    const row = await rejectOk(applicantId, documentId);
    expect(row.document_type).toBe(DOC_TYPE);
    // Not queued, because the applicant is out of the active lists.
    expect(await entry(applicantId)).toBeUndefined();
  });

  test("rejected document → Nachreichung offen; replacement → Nachgereicht; verified → gone", async () => {
    const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
    await rejectOk(applicantId, documentId);

    const waiting = await entry(applicantId);
    expect(waiting).toMatchObject({ needs_review: false, notification_failed: false });
    expect(waiting!.documents).toEqual([
      expect.objectContaining({ document_type: DOC_TYPE, state: "waiting" }),
    ]);

    const replacementId = await replaceDocument(applicantId, requirementId, documentId);
    const submitted = await entry(applicantId);
    expect(submitted).toMatchObject({ needs_review: true });
    expect(submitted!.documents).toEqual([
      expect.objectContaining({ document_type: DOC_TYPE, state: "submitted" }),
    ]);

    expectRpcSuccess(await verify(applicantId, replacementId));
    expect(await entry(applicantId)).toBeUndefined();
  });

  test("an exported applicant still appears and stays exported", async () => {
    const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
    await setApplicantWorkflowExportedForTest(dbPool, applicantId);
    await rejectOk(applicantId, documentId);
    expect((await entry(applicantId))!.documents[0].state).toBe("waiting");

    await replaceDocument(applicantId, requirementId, documentId);
    expect((await entry(applicantId))!.documents[0].state).toBe("submitted");
    expect(await workflowStatus(applicantId)).toBe("exported");
  });

  test("several documents are summarized in ONE row; review state takes precedence", async () => {
    const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
    // A second requirement requested by Office (#61 manual request), nothing uploaded yet.
    await dbPool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required)
       values ($1, 'school_certificate', false)`,
      [applicantId],
    );
    await dbPool.query(
      `insert into public.applicant_document_reminders
         (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
       values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid', array['school_certificate'], now())`,
      [applicantId],
    );
    await rejectOk(applicantId, documentId);

    let rows = (await queue()).filter((r) => r.applicant_id === applicantId);
    expect(rows).toHaveLength(1);
    expect(rows[0].needs_review).toBe(false);
    expect(rows[0].documents.map((d) => [d.document_type, d.state]).sort()).toEqual([
      [DOC_TYPE, "waiting"],
      ["school_certificate", "waiting"],
    ]);

    await replaceDocument(applicantId, requirementId, documentId);
    rows = (await queue()).filter((r) => r.applicant_id === applicantId);
    expect(rows).toHaveLength(1);
    expect(rows[0].needs_review).toBe(true);
    expect(rows[0].documents[0]).toMatchObject({ document_type: DOC_TYPE, state: "submitted" });
    expect(rows[0].documents[1]).toMatchObject({ document_type: "school_certificate", state: "waiting" });
  });

  test("failed rejection email is flagged; retry claim clears it; success keeps it clear", async () => {
    const { applicantId, documentId } = await submittedWithUploadedDocument();
    const row = await rejectOk(applicantId, documentId);

    // In flight (fresh claim) is not a failure.
    expect((await entry(applicantId))!.notification_failed).toBe(false);

    await finalize(row.reminder_id!, "failed");
    const failed = await entry(applicantId);
    expect(failed!.notification_failed).toBe(true);
    expect(failed!.documents[0]).toMatchObject({ state: "waiting", notification_failed: true });

    const retry = expectRpcSuccess(
      await client.rpc("office_retry_document_rejection_notification", {
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_branch: "Mannheim",
      }),
    ) as RejectRow[];
    expect(retry[0].should_notify).toBe(true);
    expect((await entry(applicantId))!.notification_failed).toBe(false);

    await finalize(retry[0].reminder_id!, "sent");
    const sent = await entry(applicantId);
    expect(sent!.notification_failed).toBe(false);
    expect(sent!.documents[0].state).toBe("waiting");
  });

  test("a claim stuck longer than the staleness threshold counts as failed", async () => {
    const { applicantId, documentId } = await submittedWithUploadedDocument();
    const row = await rejectOk(applicantId, documentId);
    await dbPool.query(
      "update public.applicant_document_reminders set last_attempt_at = now() - interval '31 minutes' where id = $1",
      [row.reminder_id],
    );
    expect((await entry(applicantId))!.notification_failed).toBe(true);
  });

  test("an applicant manually set to In Nachreichung / Nachgereicht appears with its workflow status and no documents", async () => {
    const { applicantId } = await submittedWithUploadedDocument();
    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "missing_info_requested",
        p_office_user_id: officeUserId,
        p_clarification_reason: "bitte nachreichen",
        p_office_branch: "Mannheim",
      }),
    );
    let row = (await entry(applicantId)) as (QueueRow & { workflow_status: string }) | undefined;
    expect(row).toMatchObject({ workflow_status: "missing_info_requested", needs_review: false, documents: [] });

    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "supplied",
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );
    row = (await entry(applicantId)) as (QueueRow & { workflow_status: string }) | undefined;
    expect(row).toMatchObject({ workflow_status: "supplied", needs_review: true });
  });

  test("other branches never see the applicant; branch is mandatory", async () => {
    const { applicantId, documentId } = await submittedWithUploadedDocument();
    await rejectOk(applicantId, documentId);

    expect((await queue("Hannover")).some((r) => r.applicant_id === applicantId)).toBe(false);
    expectRpcError(
      await client.rpc("office_get_document_update_queue", { p_office_branch: null }),
      "P0004",
    );
  });

  test("anon and authenticated roles cannot execute the queue RPC", async () => {
    const { rows } = await dbPool.query(
      `select has_function_privilege('anon', 'public.office_get_document_update_queue(public.branch_enum, text)', 'execute') as a,
              has_function_privilege('authenticated', 'public.office_get_document_update_queue(public.branch_enum, text)', 'execute') as u,
              has_function_privilege('service_role', 'public.office_get_document_update_queue(public.branch_enum, text)', 'execute') as s`,
    );
    expect(rows[0]).toEqual({ a: false, u: false, s: true });
  });
});
