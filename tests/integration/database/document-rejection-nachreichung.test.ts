import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmployment,
  saveValidEmploymentV2,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  generateResumeToken,
  generateResumeTokenId,
  hashResumeToken,
} from "@/lib/applicants/tokens";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";
import { evaluateDocumentEligibility } from "@/lib/zvoove/outbound/document-eligibility";
import type { ExportableDocument } from "@/lib/zvoove/outbound/document-export-rpc";

// Office rejection = reject + open Nachreichung for that document +
// notification row, in one transaction
// (supabase/migrations/20261008090000_document_rejection_nachreichung.sql).
// The database half of the ticket: atomicity, access scope, idempotency,
// retry claim, workflow/profile immutability, and how the replacement
// re-enters the (unchanged) incremental Zvoove export.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const REJECTION_REASON = "Die Rückseite fehlt. Bitte beide Seiten hochladen.";
const DOC_TYPE = "infection_protection_instruction";
const CHECKSUM = "b".repeat(64);

type RejectRow = {
  reminder_id: string | null;
  recipient_email: string | null;
  document_type: string;
  rejection_reason: string;
  should_notify: boolean;
};

describe.skipIf(!hasIsolatedTestEnvironment)("Office document rejection → Nachreichung", () => {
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

  async function reminderRows(applicantId: string) {
    const { rows } = await dbPool.query(
      `select id, reminder_type, status, recipient_email, missing_document_types, rejected_document_id, sent_by
         from public.applicant_document_reminders where applicant_id = $1 order by created_at`,
      [applicantId],
    );
    return rows;
  }

  async function isOpen(applicantId: string, requirementId: string): Promise<boolean> {
    return expectRpcSuccess(
      await client.rpc("applicant_has_open_document_request", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
      }),
    ) as boolean;
  }

  async function workflowStatus(applicantId: string): Promise<string> {
    const { rows } = await dbPool.query("select status from public.applicant_office_workflow where applicant_id = $1", [
      applicantId,
    ]);
    return rows[0].status;
  }

  async function exportableDocuments(applicantId: string): Promise<ExportableDocument[]> {
    const rows = expectRpcSuccess(
      await client.rpc("office_get_applicant_documents", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
    ) as Array<{ requirement_id: string; document_type: string; is_required: boolean; document_id: string | null; status: ExportableDocument["status"] }>;
    return rows.map((row) => ({
      requirementId: row.requirement_id,
      documentType: row.document_type,
      isRequired: row.is_required,
      documentId: row.document_id,
      status: row.status,
    }));
  }

  describe("rejecting a document of a submitted applicant", () => {
    test("persists the rejection, opens access for that requirement and creates exactly one notification row to send", async () => {
      const { applicantId, email, requirementId, documentId } = await submittedWithUploadedDocument();
      expect(await isOpen(applicantId, requirementId)).toBe(false);

      const row = await rejectOk(applicantId, documentId, `  ${REJECTION_REASON}  `);

      expect(row.should_notify).toBe(true);
      expect(row.document_type).toBe(DOC_TYPE);
      expect(row.rejection_reason).toBe(REJECTION_REASON);
      expect(row.recipient_email).toBe(email.toLowerCase());

      const { rows: docs } = await dbPool.query(
        "select status, rejection_reason, rejected_by, rejected_at from public.applicant_documents where id = $1",
        [documentId],
      );
      expect(docs[0].status).toBe("rejected");
      expect(docs[0].rejection_reason).toBe(REJECTION_REASON);
      expect(docs[0].rejected_by).toBe(officeUserId);
      expect(docs[0].rejected_at).not.toBeNull();

      const reminders = await reminderRows(applicantId);
      expect(reminders).toHaveLength(1);
      expect(reminders[0]).toMatchObject({
        id: row.reminder_id,
        reminder_type: "office_missing_documents_request",
        status: "claimed",
        missing_document_types: [DOC_TYPE],
        rejected_document_id: documentId,
        sent_by: officeUserId,
      });

      expect(await isOpen(applicantId, requirementId)).toBe(true);
    });

    test("an unauthorized branch cannot reject: nothing changes and no reminder row exists", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();

      expectRpcError(await reject(applicantId, documentId, REJECTION_REASON, "Hannover"), "P0002");
      expectRpcError(await reject(applicantId, documentId, REJECTION_REASON, null as unknown as string), "P0004");

      const { rows } = await dbPool.query("select status from public.applicant_documents where id = $1", [documentId]);
      expect(rows[0].status).toBe("uploaded");
      expect(await reminderRows(applicantId)).toHaveLength(0);
    });

    test("an invalid reason rolls back completely (no rejection, no reminder row, no access)", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();

      expectRpcError(await reject(applicantId, documentId, "   "), "P0004");
      expectRpcError(await reject(applicantId, documentId, "x".repeat(1001)), "P0004");

      const { rows } = await dbPool.query("select status from public.applicant_documents where id = $1", [documentId]);
      expect(rows[0].status).toBe("uploaded");
      expect(await reminderRows(applicantId)).toHaveLength(0);
      expect(await isOpen(applicantId, requirementId)).toBe(false);
    });

    test("a document that is not 'uploaded' cannot be rejected (P0003) and creates no reminder", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
        }),
      );

      expectRpcError(await reject(applicantId, documentId), "P0003");
      expect(await reminderRows(applicantId)).toHaveLength(0);
    });

    test("an applicant who can no longer act (completed) is rejected without a reminder row or opened access", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      await dbPool.query("update public.applicants set status = 'completed' where id = $1", [applicantId]);

      const row = await rejectOk(applicantId, documentId);

      expect(row).toMatchObject({ reminder_id: null, recipient_email: null, should_notify: false });
      expect(await reminderRows(applicantId)).toHaveLength(0);
      expect(await isOpen(applicantId, requirementId)).toBe(false);
    });
  });

  describe("idempotency and retry", () => {
    test("a repeated rejection of the same document version (double click / retry) yields one row and asks for no second email", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();

      const first = await rejectOk(applicantId, documentId);
      const second = await rejectOk(applicantId, documentId, "Ein anderer Grund");
      const third = await rejectOk(applicantId, documentId);

      expect(first.should_notify).toBe(true);
      expect(second.should_notify).toBe(false);
      expect(third.should_notify).toBe(false);
      // The originally stored reason wins on a replay.
      expect(second.rejection_reason).toBe(REJECTION_REASON);
      expect(second.reminder_id).toBe(first.reminder_id);
      expect(await reminderRows(applicantId)).toHaveLength(1);
    });

    test("concurrent rejections of the same document produce one row and exactly one should_notify", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();

      const results = await Promise.all([1, 2, 3, 4].map(() => reject(applicantId, documentId)));
      const rows = results.map((result) => (expectRpcSuccess(result) as RejectRow[])[0]);

      expect(rows.filter((row) => row.should_notify)).toHaveLength(1);
      expect(new Set(rows.map((row) => row.reminder_id)).size).toBe(1);
      expect(await reminderRows(applicantId)).toHaveLength(1);
    });

    test("email failure: the row is 'failed', the rejection and open access stand, and Office can retry exactly once at a time", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      const first = await rejectOk(applicantId, documentId);
      await finalize(first.reminder_id!, "failed");

      // Rejection stands; access stays open although the email never left.
      const { rows } = await dbPool.query("select status from public.applicant_documents where id = $1", [documentId]);
      expect(rows[0].status).toBe("rejected");
      expect(await isOpen(applicantId, requirementId)).toBe(true);

      // Listed as unsent for the Office UI.
      const unsent = expectRpcSuccess(
        await client.rpc("office_list_unsent_rejection_notifications", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
      ) as { document_id: string }[];
      expect(unsent.map((row) => row.document_id)).toEqual([documentId]);

      // A replayed reject and an explicit retry: only the first claimant may send.
      const retry = (expectRpcSuccess(
        await client.rpc("office_retry_document_rejection_notification", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_branch: "Mannheim",
        }),
      ) as RejectRow[])[0];
      expect(retry.should_notify).toBe(true);
      expect(retry.reminder_id).toBe(first.reminder_id);
      expect((await rejectOk(applicantId, documentId)).should_notify).toBe(false);

      // In flight → no longer listed as unsent.
      const inFlight = expectRpcSuccess(
        await client.rpc("office_list_unsent_rejection_notifications", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
      ) as unknown[];
      expect(inFlight).toEqual([]);

      await finalize(first.reminder_id!, "sent");
      const afterSent = (expectRpcSuccess(
        await client.rpc("office_retry_document_rejection_notification", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_branch: "Mannheim",
        }),
      ) as RejectRow[])[0];
      expect(afterSent.should_notify).toBe(false);
      expect(await reminderRows(applicantId)).toHaveLength(1);
    });

    test("a claim stuck in 'claimed' (crashed process) becomes retryable only after the staleness threshold", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();
      const first = await rejectOk(applicantId, documentId);
      expect((await rejectOk(applicantId, documentId)).should_notify).toBe(false);

      await dbPool.query(
        "update public.applicant_document_reminders set last_attempt_at = now() - interval '31 minutes' where id = $1",
        [first.reminder_id],
      );

      const stale = expectRpcSuccess(
        await client.rpc("office_list_unsent_rejection_notifications", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
      ) as unknown[];
      expect(stale).toHaveLength(1);
      expect((await rejectOk(applicantId, documentId)).should_notify).toBe(true);
      expect((await rejectOk(applicantId, documentId)).should_notify).toBe(false);
    });

    test("finalize is single-shot and only for rejection notifications", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();
      const first = await rejectOk(applicantId, documentId);
      await finalize(first.reminder_id!, "sent");

      expectRpcError(
        await client.rpc("finalize_document_rejection_notification", {
          p_reminder_id: first.reminder_id,
          p_status: "failed",
          p_recovery_token_id: null,
        }),
        "P0002",
      );
      const manual = expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: applicantId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: "x@example.test",
          p_missing_document_types: [DOC_TYPE],
          p_recovery_token_id: null,
          p_office_branch: "Mannheim",
        }),
      ) as { reminder_id: string }[];
      expectRpcError(
        await client.rpc("finalize_document_rejection_notification", {
          p_reminder_id: manual[0].reminder_id,
          p_status: "failed",
          p_recovery_token_id: null,
        }),
        "P0002",
      );
    });

    test("a replaced or verified document no longer offers a retry", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      const first = await rejectOk(applicantId, documentId);
      await finalize(first.reminder_id!, "failed");
      await replaceDocument(applicantId, requirementId, documentId);

      expectRpcError(
        await client.rpc("office_retry_document_rejection_notification", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_branch: "Mannheim",
        }),
        "P0003",
      );
      const unsent = expectRpcSuccess(
        await client.rpc("office_list_unsent_rejection_notifications", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
      ) as unknown[];
      expect(unsent).toEqual([]);
    });
  });

  describe("secure link scope (access rules the emailed link relies on)", () => {
    test("replacement of the rejected document is permitted, and rejecting the replacement later creates a fresh notification", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      const first = await rejectOk(applicantId, documentId);

      const replacementId = await replaceDocument(applicantId, requirementId, documentId);
      const { rows } = await dbPool.query("select id, status from public.applicant_documents where requirement_id = $1", [
        requirementId,
      ]);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
      expect(byId[documentId]).toBe("superseded");
      expect(byId[replacementId]).toBe("uploaded");

      // Still open until Office verifies the replacement…
      expect(await isOpen(applicantId, requirementId)).toBe(true);
      const second = await rejectOk(applicantId, replacementId, "Immer noch unscharf");
      expect(second.should_notify).toBe(true);
      expect(second.reminder_id).not.toBe(first.reminder_id);
      expect(await reminderRows(applicantId)).toHaveLength(2);
    });

    test("a second, unrelated requirement stays locked", async () => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      void email;
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "university_student" }));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
      const infectionReq = await requirementIdFor(applicantId, DOC_TYPE);
      const universityReq = await requirementIdFor(applicantId, "university_enrollment_certificate");
      const documentId = await uploadAndConfirm(applicantId, infectionReq);
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: true,
          p_privacy_notice_version: "test-v1",
        }),
      );

      await rejectOk(applicantId, documentId);

      expectRpcSuccess(await prepare(applicantId, infectionReq));
      expectRpcError(await prepare(applicantId, universityReq), "P0003");
      expect(await isOpen(applicantId, universityReq)).toBe(false);
    });

    test("another applicant's requirement is not opened by this rejection", async () => {
      const a = await submittedWithUploadedDocument();
      const b = await submittedWithUploadedDocument();
      await rejectOk(a.applicantId, a.documentId);

      expect(await isOpen(b.applicantId, b.requirementId)).toBe(false);
      expectRpcError(await prepare(b.applicantId, b.requirementId), "P0003");
    });

    test("submitted profile data stays locked while the document is open for replacement", async () => {
      const { applicantId, documentId } = await submittedWithUploadedDocument();
      await rejectOk(applicantId, documentId);

      expectRpcError(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-02-01" }), "P0003");
      const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicantId]);
      expect(rows[0].status).toBe("submitted");
    });
  });

  describe("several document-request links stay valid together", () => {
    /** Mints a reminder link the way the app does (hash stored, raw returned only here). */
    async function mintLink(applicantId: string, expiresInDays = 3) {
      const raw = generateResumeToken();
      const hash = hashResumeToken(raw);
      expectRpcSuccess(
        await client.rpc("create_applicant_reminder_recovery_token", {
          p_applicant_id: applicantId,
          p_token_hash: hash,
          p_expires_at: new Date(Date.now() + expiresInDays * 86_400_000).toISOString(),
        }),
      );
      return { raw, hash };
    }

    function open(link: { hash: string }) {
      return client.rpc("consume_applicant_recovery_token", {
        p_token_hash: link.hash,
        p_new_resume_token_id: generateResumeTokenId(),
        p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
      });
    }

    /** A submitted applicant with two uploaded documents (university student: certificate + Belehrung). */
    async function submittedWithTwoDocuments() {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "university_student" }));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
      const reqA = await requirementIdFor(applicantId, "university_enrollment_certificate");
      const reqB = await requirementIdFor(applicantId, DOC_TYPE);
      const docA = await uploadAndConfirm(applicantId, reqA);
      const docB = await uploadAndConfirm(applicantId, reqB);
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: true,
          p_privacy_notice_version: "test-v1",
        }),
      );
      return { applicantId, reqA, reqB, docA, docB };
    }

    test("reject A → link A; reject B → link B; link A still works after B and each request is scoped to its own document", async () => {
      const { applicantId, reqA, reqB, docA, docB } = await submittedWithTwoDocuments();

      await rejectOk(applicantId, docA);
      const linkA = await mintLink(applicantId);
      expect(await isOpen(applicantId, reqA)).toBe(true);
      expect(await isOpen(applicantId, reqB)).toBe(false);

      await rejectOk(applicantId, docB);
      const linkB = await mintLink(applicantId);
      expect(await isOpen(applicantId, reqB)).toBe(true);

      // Both emails' links are still live after the second mint.
      const { rows: live } = await dbPool.query(
        "select count(*)::int as n from public.applicant_recovery_tokens where applicant_id = $1 and consumed_at is null and expires_at > now()",
        [applicantId],
      );
      expect(live[0].n).toBe(2);

      const openedA = (expectRpcSuccess(await open(linkA)) as { redirect_target: string }[])[0];
      expect(openedA.redirect_target).toBe("documents");
      // Using A does not burn B.
      const openedB = (expectRpcSuccess(await open(linkB)) as { redirect_target: string }[])[0];
      expect(openedB.redirect_target).toBe("documents");

      // Authorization is by persisted request, not by which link was used.
      expectRpcSuccess(await prepare(applicantId, reqA));
      expectRpcSuccess(await prepare(applicantId, reqB));
    });

    test("a link is single-use and an expired link still fails", async () => {
      const { applicantId, docA } = await submittedWithTwoDocuments();
      await rejectOk(applicantId, docA);
      const used = await mintLink(applicantId);
      const expired = await mintLink(applicantId);
      await dbPool.query(
        `update public.applicant_recovery_tokens
            set created_at = now() - interval '4 days', expires_at = now() - interval '1 day'
          where token_hash = $1`,
        [expired.hash],
      );

      expectRpcSuccess(await open(used));
      expectRpcError(await open(used), "P0002");
      expectRpcError(await open(expired), "P0002");
    });

    test("manual requests and rejections in any order never invalidate an earlier reminder link", async () => {
      const { applicantId, docA } = await submittedWithTwoDocuments();
      const manual1 = await mintLink(applicantId);
      const manual2 = await mintLink(applicantId);
      await rejectOk(applicantId, docA);
      const rejection = await mintLink(applicantId);

      for (const link of [manual1, manual2, rejection]) {
        expectRpcSuccess(await open(link));
      }
    });

    test("an applicant's own self-service link request still retires earlier unconsumed tokens", async () => {
      const { applicantId } = await submittedWithTwoDocuments();
      const reminder = await mintLink(applicantId);
      const { rows } = await dbPool.query("select email from public.applicants where id = $1", [applicantId]);
      expectRpcSuccess(
        await client.rpc("create_applicant_recovery_token", {
          p_normalized_email: rows[0].email.toLowerCase(),
          p_token_hash: hashResumeToken(generateResumeToken()),
          p_expires_at: new Date(Date.now() + 1_800_000).toISOString(),
        }),
      );

      expectRpcError(await open(reminder), "P0002");
    });

    test("only hashes are stored: no column of any token row contains the raw token", async () => {
      const { applicantId } = await submittedWithTwoDocuments();
      const link = await mintLink(applicantId);

      const { rows } = await dbPool.query(
        "select to_jsonb(t)::text as row from public.applicant_recovery_tokens t where applicant_id = $1",
        [applicantId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].row).not.toContain(link.raw);
      expect(rows[0].row).toContain(link.hash);
      expect(link.hash).not.toBe(link.raw);
    });

    test("opening any link leaves the submitted profile locked and the applicant submitted", async () => {
      const { applicantId, docA } = await submittedWithTwoDocuments();
      await rejectOk(applicantId, docA);
      const link = await mintLink(applicantId);
      expectRpcSuccess(await open(link));

      expectRpcError(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-02-01" }), "P0003");
      const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicantId]);
      expect(rows[0].status).toBe("submitted");
    });
  });

  describe("interplay with the incremental Zvoove export", () => {
    function transitionToExportReady(applicantId: string) {
      return client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      });
    }

    async function claimToken(applicantId: string, scope: "full" | "documents_only"): Promise<string> {
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
          p_office_user_id: officeUserId,
          p_scope: scope,
        }),
      ) as Array<Record<string, unknown>>;
      return rows[0].export_claim_token as string;
    }

    async function exportApplicantFully(applicantId: string) {
      expectRpcSuccess(await transitionToExportReady(applicantId));
      expectRpcSuccess(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: `rejection-test-${Date.now()}-${randomUUID()}`,
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000002",
          p_zvoove_office_id: 100,
        }),
      );
      const token = await claimToken(applicantId, "full");
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));
    }

    async function exportStates(applicantId: string): Promise<Map<string, string>> {
      const rows = expectRpcSuccess(
        await client.rpc("office_get_document_export_states", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
      ) as Array<{ document_id: string; export_state: string }>;
      return new Map(rows.map((row) => [row.document_id, row.export_state]));
    }

    test("an already exported applicant stays exported through rejection, and the document is opened for replacement", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      await exportApplicantFully(applicantId);
      expect(await workflowStatus(applicantId)).toBe("exported");

      const row = await rejectOk(applicantId, documentId);

      expect(row.should_notify).toBe(true);
      expect(await workflowStatus(applicantId)).toBe("exported");
      expect(await isOpen(applicantId, requirementId)).toBe(true);
      const replacementId = await replaceDocument(applicantId, requirementId, documentId);
      expect(await workflowStatus(applicantId)).toBe("exported");
      expect(replacementId).toBeTruthy();
      const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicantId]);
      expect(rows[0].status).toBe("submitted");
    });

    test("the rejected document, and an unreviewed replacement, are not exportable; a verified replacement is", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      await exportApplicantFully(applicantId);

      await rejectOk(applicantId, documentId);
      expect(evaluateDocumentEligibility(await exportableDocuments(applicantId)).toExport).toEqual([]);

      const replacementId = await replaceDocument(applicantId, requirementId, documentId);
      expect(evaluateDocumentEligibility(await exportableDocuments(applicantId)).toExport).toEqual([]);

      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: replacementId,
          p_office_user_id: officeUserId,
        }),
      );
      expect(evaluateDocumentEligibility(await exportableDocuments(applicantId)).toExport).toEqual([
        { documentType: DOC_TYPE, documentId: replacementId },
      ]);
      // Access closes once verified.
      expect(await isOpen(applicantId, requirementId)).toBe(false);
    });

    test("after verification the replacement transfers on its own via documents_only; workflow stays exported", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      await exportApplicantFully(applicantId);
      await rejectOk(applicantId, documentId);
      const replacementId = await replaceDocument(applicantId, requirementId, documentId);
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: replacementId,
          p_office_user_id: officeUserId,
        }),
      );
      expect((await exportStates(applicantId)).get(replacementId)).toBe("not_exported");

      const token = await claimToken(applicantId, "documents_only");
      expectRpcSuccess(
        await client.rpc("zvoove_export_record_document_result", {
          p_claim_token: token,
          p_applicant_id: applicantId,
          p_applicant_document_id: replacementId,
          p_sha256_checksum: CHECKSUM,
          p_resolved_resource_type: "candidate",
          p_resolved_resource_id: "300000002",
          p_document_route: "GB",
          p_status: "success",
          p_error_code: null,
          p_error_http_status: null,
          p_zvoove_kontakt_id: 9,
          p_zvoove_contact_id: 5,
          p_zvoove_contact_db_id: 0,
        }),
      );
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));

      expect((await exportStates(applicantId)).get(replacementId)).toBe("exported");
      expect(await workflowStatus(applicantId)).toBe("exported");
    });
  });

  describe("state the future Aktualisierung dashboard can derive from", () => {
    test("waiting for applicant → Nachgereicht (needs review) is derivable from persisted rows alone", async () => {
      const { applicantId, requirementId, documentId } = await submittedWithUploadedDocument();
      await rejectOk(applicantId, documentId);

      // Waiting for the applicant: the requirement's current document is 'rejected'.
      const waiting = await dbPool.query(
        `select 1 from public.applicant_documents where requirement_id = $1 and status = 'rejected'`,
        [requirementId],
      );
      expect(waiting.rowCount).toBe(1);

      const replacementId = await replaceDocument(applicantId, requirementId, documentId);

      // Nachgereicht: current document is 'uploaded' AND a superseded predecessor carries rejected_at
      // (the rejection evidence survives supersession) — Office needs to review it.
      const { rows } = await dbPool.query(
        `select cur.id as current_id, prev.id as rejected_id, prev.rejected_at, prev.rejection_reason, r.status as notification_status
           from public.applicant_documents cur
           join public.applicant_documents prev
             on prev.requirement_id = cur.requirement_id and prev.status = 'superseded' and prev.rejected_at is not null
           join public.applicant_document_reminders r on r.rejected_document_id = prev.id
          where cur.requirement_id = $1 and cur.status = 'uploaded'`,
        [requirementId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].current_id).toBe(replacementId);
      expect(rows[0].rejected_id).toBe(documentId);
      expect(rows[0].rejection_reason).toBe(REJECTION_REASON);
      expect(rows[0].notification_status).toBe("claimed");
    });
  });
});
