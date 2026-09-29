import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmployment,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

// P1-B — Nachreichung for submitted applicants with missing documents
// (supabase/migrations/20261007090000_submitted_applicant_document_nachreichung.sql).
// Covers the database half of the flow end to end: submit with a
// document missing → the reminder job picks the submitted applicant up →
// a sent reminder opens exactly the named document for upload → upload
// → nothing missing any more → no further reminder; and that none of
// this ever makes the applicant export-ready while a required document
// is not verified.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Category = "standard" | "infection_protection";

describe.skipIf(!hasIsolatedTestEnvironment)("Nachreichung for submitted applicants (P1-B)", () => {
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

  async function requirementIdFor(applicantId: string, documentType: string): Promise<string> {
    const { data } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", documentType)
      .single();
    return data!.id as string;
  }

  function prepareUpload(applicantId: string, requirementId: string) {
    const fixture = tinyPngFixture();
    return client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: fixture.filename,
      p_mime_type: fixture.mimeType,
      p_file_size: fixture.fileSize,
      p_replaced_document_id: null,
    });
  }

  async function uploadAndConfirm(applicantId: string, requirementId: string): Promise<string> {
    const prep = expectRpcSuccess(await prepareUpload(applicantId, requirementId)) as {
      document_id: string;
      storage_path: string;
    }[];
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_upload", {
        p_applicant_id: applicantId,
        p_document_id: prep[0].document_id,
      }),
    );
    return prep[0].document_id;
  }

  /** A complete EU profile, submitted WITHOUT the required Infektionsschutzbelehrung. */
  async function submittedWithMissingDocument(): Promise<{ applicantId: string; email: string }> {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "test-v1",
      }),
    );
    return { applicantId, email };
  }

  async function backdate(applicantId: string, column: "first_activity_at" | "submitted_at", hoursAgo: number) {
    await dbPool.query(`update public.applicants set ${column} = now() - interval '1 hour' * $2 where id = $1`, [
      applicantId,
      hoursAgo,
    ]);
  }

  async function candidateIds(category: Category): Promise<string[]> {
    const rows = expectRpcSuccess(
      await client.rpc("internal_list_automatic_reminder_candidates", { p_category: category }),
    ) as { applicant_id: string }[];
    return rows.map((row) => row.applicant_id);
  }

  async function automaticReminder(
    applicantId: string,
    email: string,
    category: Category,
    documentTypes: string[],
    finalStatus: "sent" | "failed" | null,
  ) {
    const claimed = expectRpcSuccess(
      await client.rpc("claim_automatic_document_reminder", {
        p_applicant_id: applicantId,
        p_category: category,
        p_recipient_email: email,
        p_missing_document_types: documentTypes,
      }),
    ) as { reminder_id: string }[];
    if (finalStatus) {
      expectRpcSuccess(
        await client.rpc("finalize_automatic_document_reminder", {
          p_reminder_id: claimed[0].reminder_id,
          p_expected_category: category,
          p_status: finalStatus,
          p_recovery_token_id: null,
        }),
      );
    }
  }

  async function completion(applicantId: string) {
    const rows = expectRpcSuccess(
      await client.rpc("get_document_completion", { p_applicant_id: applicantId }),
    ) as { required_count: number; completed_required_count: number; is_complete: boolean }[];
    return rows[0];
  }

  describe("submission with missing documents", () => {
    test("is allowed, sets status 'submitted', starts the Office workflow, and leaves the requirement outstanding", async () => {
      const { applicantId } = await submittedWithMissingDocument();

      const { rows } = await dbPool.query(
        `select a.status, a.submitted_at, w.status as workflow_status
           from public.applicants a
           join public.applicant_office_workflow w on w.applicant_id = a.id
          where a.id = $1`,
        [applicantId],
      );
      expect(rows[0].status).toBe("submitted");
      expect(rows[0].submitted_at).not.toBeNull();
      expect(rows[0].workflow_status).toBe("new");

      const result = await completion(applicantId);
      expect(Number(result.required_count)).toBe(1);
      expect(Number(result.completed_required_count)).toBe(0);
      expect(result.is_complete).toBe(false);
    });

    test("without any sent reminder or Office request, a submitted applicant still cannot upload (scoped, not a blanket unlock)", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
      expectRpcError(await prepareUpload(applicantId, requirementId), "P0003");
    });

    test("submitted profile data stays locked (profile RPCs still reject a submitted applicant)", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      expectRpcError(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-02-01" }), "P0003");
    });
  });

  describe("internal_list_automatic_reminder_candidates — submitted applicants", () => {
    test("a recently submitted applicant is a 'standard' candidate once 48h since first activity have passed", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      await backdate(applicantId, "first_activity_at", 49);
      expect(await candidateIds("standard")).toContain(applicantId);
    });

    test("…and an 'infection_protection' candidate once 7 days have passed, not before", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      await backdate(applicantId, "first_activity_at", 6 * 24);
      expect(await candidateIds("infection_protection")).not.toContain(applicantId);
      await backdate(applicantId, "first_activity_at", 7 * 24 + 1);
      expect(await candidateIds("infection_protection")).toContain(applicantId);
    });

    test("a submitted applicant whose first activity was under 48h ago is not a candidate yet (timing unchanged)", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      await backdate(applicantId, "first_activity_at", 47);
      expect(await candidateIds("standard")).not.toContain(applicantId);
    });

    test("a submission older than 14 days is never a candidate", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      await backdate(applicantId, "first_activity_at", 30 * 24);
      await backdate(applicantId, "submitted_at", 15 * 24);
      expect(await candidateIds("standard")).not.toContain(applicantId);
      expect(await candidateIds("infection_protection")).not.toContain(applicantId);
    });

    test.each(["export_ready", "exported"])(
      "a submitted applicant whose Office workflow is already %s is never a candidate",
      async (workflowStatus) => {
        const { applicantId } = await submittedWithMissingDocument();
        await backdate(applicantId, "first_activity_at", 49);
        await dbPool.query("update public.applicant_office_workflow set status = $2 where applicant_id = $1", [
          applicantId,
          workflowStatus,
        ]);
        expect(await candidateIds("standard")).not.toContain(applicantId);
      },
    );

    test("a category already sent while in_progress is never sent again after submission (no duplicate)", async () => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      await automaticReminder(applicantId, email, "standard", ["residence_permit"], "sent");
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "test-v1",
        }),
      );
      await backdate(applicantId, "first_activity_at", 49);
      expect(await candidateIds("standard")).not.toContain(applicantId);
    });

    test("once the submitted applicant's own reminder is sent, it is never a candidate for that category again", async () => {
      const { applicantId, email } = await submittedWithMissingDocument();
      await backdate(applicantId, "first_activity_at", 7 * 24 + 1);
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");
      expect(await candidateIds("infection_protection")).not.toContain(applicantId);
    });
  });

  describe("a sent automatic reminder opens the Nachreichung for a submitted applicant", () => {
    test("end to end: reminder → upload of exactly that document → completion → no longer open once verified", async () => {
      const { applicantId, email } = await submittedWithMissingDocument();
      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");

      const openIds = expectRpcSuccess(
        await client.rpc("applicant_open_document_request_requirement_ids", { p_applicant_id: applicantId }),
      ) as { requirement_id: string }[];
      expect(openIds.map((row) => row.requirement_id)).toEqual([requirementId]);

      const documentId = await uploadAndConfirm(applicantId, requirementId);

      const afterUpload = await completion(applicantId);
      expect(afterUpload.is_complete).toBe(true);

      // Applicant status is not touched by the Nachreichung.
      const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicantId]);
      expect(rows[0].status).toBe("submitted");

      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
        }),
      );
      const stillOpen = expectRpcSuccess(
        await client.rpc("applicant_has_open_document_request", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
        }),
      );
      expect(stillOpen).toBe(false);
      expectRpcError(await prepareUpload(applicantId, requirementId), "P0003");
    });

    test("a reminder sent while still in_progress keeps the named document open after submission", async () => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "test-v1",
        }),
      );

      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
      expectRpcSuccess(await prepareUpload(applicantId, requirementId));
    });

    test.each([
      ["claimed", null],
      ["failed", "failed"],
    ] as const)("a '%s' automatic reminder (no email delivered) opens nothing", async (_label, finalStatus) => {
      const { applicantId, email } = await submittedWithMissingDocument();
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], finalStatus);

      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
      expectRpcError(await prepareUpload(applicantId, requirementId), "P0003");
    });

    test("only the document types named in the reminder are opened — any other requirement stays locked", async () => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "university_student" }));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "test-v1",
        }),
      );
      await automaticReminder(applicantId, email, "standard", ["university_enrollment_certificate"], "sent");

      expectRpcSuccess(
        await prepareUpload(applicantId, await requirementIdFor(applicantId, "university_enrollment_certificate")),
      );
      expectRpcError(
        await prepareUpload(applicantId, await requirementIdFor(applicantId, "infection_protection_instruction")),
        "P0003",
      );
    });

    test("an in_progress applicant's display set is unchanged by a sent automatic reminder (only Office requests show)", async () => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");

      const openIds = expectRpcSuccess(
        await client.rpc("applicant_open_document_request_requirement_ids", { p_applicant_id: applicantId }),
      ) as { requirement_id: string }[];
      expect(openIds).toEqual([]);
      // …and ordinary in_progress upload access is unchanged.
      expectRpcSuccess(
        await prepareUpload(applicantId, await requirementIdFor(applicantId, "infection_protection_instruction")),
      );
    });

    test("a completed applicant stays fully locked even with a sent automatic reminder", async () => {
      const { applicantId, email } = await submittedWithMissingDocument();
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");
      await dbPool.query("update public.applicants set status = 'completed' where id = $1", [applicantId]);

      expectRpcError(
        await prepareUpload(applicantId, await requirementIdFor(applicantId, "infection_protection_instruction")),
        "P0003",
      );
    });
  });

  describe("Zvoove / export-ready gate is unchanged", () => {
    function transitionToExportReady(applicantId: string) {
      return client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      });
    }

    test("submitted + missing required document is not export-ready (predicate false, transition P0006)", async () => {
      const { applicantId } = await submittedWithMissingDocument();

      const { data: verified } = await client.rpc("applicant_required_documents_verified", {
        p_applicant_id: applicantId,
      });
      expect(verified).toBe(false);
      expectRpcError(await transitionToExportReady(applicantId), "P0006");
    });

    test("a document supplied via Nachreichung but not yet verified still does not make it export-ready", async () => {
      const { applicantId, email } = await submittedWithMissingDocument();
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");
      await uploadAndConfirm(applicantId, await requirementIdFor(applicantId, "infection_protection_instruction"));

      expectRpcError(await transitionToExportReady(applicantId), "P0006");
    });

    test("the export claim itself is refused while a required document is unverified, even if the workflow were export_ready", async () => {
      const { applicantId } = await submittedWithMissingDocument();
      await dbPool.query("update public.applicant_office_workflow set status = 'export_ready' where applicant_id = $1", [
        applicantId,
      ]);

      const claim = await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
      });
      expectRpcError(claim, "P0006");
    });

    test("once Office verifies the supplied document, the normal export_ready transition succeeds (complete path unchanged)", async () => {
      const { applicantId, email } = await submittedWithMissingDocument();
      await automaticReminder(applicantId, email, "infection_protection", ["infection_protection_instruction"], "sent");
      const documentId = await uploadAndConfirm(
        applicantId,
        await requirementIdFor(applicantId, "infection_protection_instruction"),
      );
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
        }),
      );

      expectRpcSuccess(await transitionToExportReady(applicantId));
    });
  });
});
