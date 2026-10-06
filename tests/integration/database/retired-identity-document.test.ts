import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  verifyRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Ticket P1 — identity_document (Ausweis/Pass) is retired. Historical
// requirement/document/export rows are simulated with direct inserts,
// exactly the shape production still holds from before the retirement;
// no RPC can create them any more.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const VALID_SHA256 = "b".repeat(64);

describe.skipIf(!hasIsolatedTestEnvironment)("Ticket P1 — retired identity_document", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    // Document-export rows are ON DELETE RESTRICT evidence — cleared
    // explicitly first (test-only), same as zvoove-document-export.test.ts.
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

  /** Inserts a pre-P1 identity_document requirement (is_required = true) and, optionally, one document on it. */
  async function insertHistoricalIdentity(
    applicantId: string,
    documentStatus: "pending_upload" | "uploaded" | "verified" | "rejected" | null,
  ): Promise<{ requirementId: string; documentId: string | null }> {
    const { rows } = await dbPool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required, max_files, reason)
       values ($1, 'identity_document', true, 2, 'Personalausweis oder Reisepass.')
       returning id`,
      [applicantId],
    );
    const requirementId = rows[0].id as string;
    if (documentStatus === null) {
      return { requirementId, documentId: null };
    }
    const { rows: docs } = await dbPool.query(
      `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status)
       values ($1, $2, 'identity_document', $3, 'ausweis.pdf', 'application/pdf', 100, $4)
       returning id`,
      [applicantId, requirementId, `applicants/${applicantId}/${requirementId}/${randomUUID()}.pdf`, documentStatus],
    );
    return { requirementId, documentId: docs[0].id as string };
  }

  async function inProgressEuApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    return applicantId;
  }

  async function submit(applicantId: string, documentAuthenticityConfirmed = true) {
    return client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: documentAuthenticityConfirmed,
      p_privacy_notice_version: "v1",
    });
  }

  /** A submitted EU applicant whose active required documents are all verified. */
  async function submittedApplicantWithVerifiedActiveDocuments(): Promise<string> {
    const applicantId = await inProgressEuApplicant();
    await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker);
    expectRpcSuccess(await submit(applicantId));
    return applicantId;
  }

  async function workflowStatus(applicantId: string): Promise<string> {
    const { rows } = await dbPool.query("select status from public.applicant_office_workflow where applicant_id = $1", [applicantId]);
    return rows[0].status as string;
  }

  function prepareUpload(applicantId: string, requirementId: string) {
    return client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: "ausweis.png",
      p_mime_type: "image/png",
      p_file_size: 500,
      p_replaced_document_id: null,
    });
  }

  describe("no new identity_document upload through any path", () => {
    test("prepare_document_upload rejects a stale identity_document requirement for an in_progress applicant (P0003), writing nothing", async () => {
      const applicantId = await inProgressEuApplicant();
      const { requirementId } = await insertHistoricalIdentity(applicantId, null);

      expectRpcError(await prepareUpload(applicantId, requirementId), "P0003");

      const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_documents where requirement_id = $1", [requirementId]);
      expect(rows[0].n).toBe(0);
    });

    test("an old Nachreichung request naming identity_document cannot reopen uploads for a submitted applicant (P0003)", async () => {
      const applicantId = await submittedApplicantWithVerifiedActiveDocuments();
      const { requirementId } = await insertHistoricalIdentity(applicantId, "rejected");
      expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: "applicant@example.invalid",
          p_missing_document_types: ["identity_document"],
          p_recovery_token_id: null,
        }),
      );

      expectRpcError(await prepareUpload(applicantId, requirementId), "P0003");
    });

    test("the other retired (Ticket 5.11.8) types are rejected the same way", async () => {
      const applicantId = await inProgressEuApplicant();
      const { rows } = await dbPool.query(
        `insert into public.applicant_document_requirements (applicant_id, document_type, is_required, max_files)
         values ($1, 'apprenticeship_document', true, 1) returning id`,
        [applicantId],
      );

      expectRpcError(await prepareUpload(applicantId, rows[0].id as string), "P0003");
    });

    test("a stale pending_upload identity_document (prepared before retirement) can never be confirmed", async () => {
      const applicantId = await inProgressEuApplicant();
      const { documentId } = await insertHistoricalIdentity(applicantId, "pending_upload");

      expectRpcError(await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: documentId }), "P0003");

      const { rows } = await dbPool.query("select status from public.applicant_documents where id = $1", [documentId]);
      expect(rows[0].status).toBe("pending_upload");
    });

    test("a historical identity_document can neither be replaced nor withdrawn (superseded)", async () => {
      const applicantId = await inProgressEuApplicant();
      const { requirementId, documentId: oldId } = await insertHistoricalIdentity(applicantId, "uploaded");
      const { rows } = await dbPool.query(
        `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status)
         values ($1, $2, 'identity_document', $3, 'neu.pdf', 'application/pdf', 100, 'pending_upload') returning id`,
        [applicantId, requirementId, `applicants/${applicantId}/${requirementId}/${randomUUID()}.pdf`],
      );

      expectRpcError(
        await client.rpc("confirm_document_replacement", {
          p_applicant_id: applicantId,
          p_new_document_id: rows[0].id,
          p_replaced_document_id: oldId,
        }),
        "P0003",
      );
      expectRpcError(await client.rpc("supersede_document", { p_applicant_id: applicantId, p_document_id: oldId }), "P0003");

      const { rows: after } = await dbPool.query("select status from public.applicant_documents where id = $1", [oldId]);
      expect(after[0].status).toBe("uploaded");
    });

    test("an active document type is unaffected — prepare still succeeds", async () => {
      const applicantId = await inProgressEuApplicant();
      const { rows } = await dbPool.query(
        "select id from public.applicant_document_requirements where applicant_id = $1 and document_type = 'infection_protection_instruction'",
        [applicantId],
      );
      expectRpcSuccess(await prepareUpload(applicantId, rows[0].id as string));
    });
  });

  describe("Office can never verify or reject a historical identity_document", () => {
    test.each(["office_verify_applicant_document", "office_reject_applicant_document"] as const)("%s rejects it with P0003 and changes nothing", async (rpc) => {
      const applicantId = await submittedApplicantWithVerifiedActiveDocuments();
      const { documentId } = await insertHistoricalIdentity(applicantId, "uploaded");

      const result = await client.rpc(rpc, {
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
        ...(rpc === "office_reject_applicant_document" ? { p_rejection_reason: "Unleserlich" } : {}),
      });
      expectRpcError(result, "P0003");

      const { rows } = await dbPool.query("select status from public.applicant_documents where id = $1", [documentId]);
      expect(rows[0].status).toBe("uploaded");
    });
  });

  describe("submission", () => {
    test("succeeds without the authenticity declaration when the only document is a historical identity_document", async () => {
      const applicantId = await inProgressEuApplicant();
      await insertHistoricalIdentity(applicantId, "uploaded");

      expectRpcSuccess(await submit(applicantId, false));

      const { rows } = await dbPool.query(
        "select document_authenticity_confirmed from public.applicant_profiles where applicant_id = $1",
        [applicantId],
      );
      expect(rows[0].document_authenticity_confirmed).toBe(false);
    });
  });

  describe("readiness gates ignore retired requirements", () => {
    test.each(["rejected", "uploaded", null] as const)(
      "applicant_required_documents_verified is true despite a historical identity_document (%s)",
      async (status) => {
        const applicantId = await submittedApplicantWithVerifiedActiveDocuments();
        await insertHistoricalIdentity(applicantId, status);

        const result = expectRpcSuccess(
          await client.rpc("applicant_required_documents_verified", { p_applicant_id: applicantId }),
        );
        expect(result).toBe(true);
      },
    );

    test("an unverified active required document still blocks (the gate itself is intact)", async () => {
      const applicantId = await inProgressEuApplicant();
      expectRpcSuccess(await submit(applicantId));

      const result = expectRpcSuccess(await client.rpc("applicant_required_documents_verified", { p_applicant_id: applicantId }));
      expect(result).toBe(false);
    });

    test("Exportbereit can be reached despite an old rejected identity_document", async () => {
      const applicantId = await submittedApplicantWithVerifiedActiveDocuments();
      await insertHistoricalIdentity(applicantId, "rejected");

      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId,
          p_target_status: "export_ready",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expect(await workflowStatus(applicantId)).toBe("export_ready");
    });
  });

  describe("Zvoove export — the 100007164 shape", () => {
    async function exportReadyLinkedApplicant(): Promise<{ applicantId: string; gbDocumentId: string; identityDocumentId: string }> {
      const applicantId = await submittedApplicantWithVerifiedActiveDocuments();
      const { documentId: identityDocumentId } = await insertHistoricalIdentity(applicantId, "verified");
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId,
          p_target_status: "export_ready",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expectRpcSuccess(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: `p1-retired-identity-${Date.now()}-${randomUUID()}`,
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000164",
          p_zvoove_office_id: 100,
        }),
      );
      const { rows } = await dbPool.query(
        "select id from public.applicant_documents where applicant_id = $1 and document_type = 'infection_protection_instruction'",
        [applicantId],
      );
      return { applicantId, gbDocumentId: rows[0].id as string, identityDocumentId: identityDocumentId! };
    }

    async function acquireClaim(applicantId: string): Promise<{ claimToken: string; attemptId: string }> {
      // Full export while export_ready; every later attempt (after the
      // applicant reached exported) is a documents_only claim.
      const { data: workflow } = await client.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
          p_office_user_id: officeUserId,
          p_scope: workflow!.status === "exported" ? "documents_only" : "full",
        }),
      ) as Array<Record<string, unknown>>;
      return { claimToken: claimed[0].export_claim_token as string, attemptId: claimed[0].export_attempt_id as string };
    }

    function record(claimToken: string, applicantId: string, documentId: string, route: string, status: "success" | "reconciliation_required") {
      return client.rpc("zvoove_export_record_document_result", {
        p_claim_token: claimToken,
        p_applicant_id: applicantId,
        p_applicant_document_id: documentId,
        p_sha256_checksum: VALID_SHA256,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000164",
        p_document_route: route,
        p_status: status,
        p_error_code: status === "success" ? null : "unexpected_status",
        p_error_http_status: null,
        p_zvoove_kontakt_id: status === "success" ? 2 : null,
        p_zvoove_contact_id: status === "success" ? 1 : null,
        p_zvoove_contact_db_id: status === "success" ? 1 : null,
      });
    }

    test("the export claim gate ignores an unverified historical identity_document", async () => {
      const { applicantId, identityDocumentId } = await exportReadyLinkedApplicant();
      await dbPool.query("update public.applicant_documents set status = 'rejected' where id = $1", [identityDocumentId]);

      await acquireClaim(applicantId);
    });

    test("an unresolved historical reconciliation_required identity_document row does not block: the applicant is exported by the partial_success attempt, and the next (documents-only) attempt leaves the historical rows untouched", async () => {
      const { applicantId, gbDocumentId, identityDocumentId } = await exportReadyLinkedApplicant();

      // Earlier attempt (pre-P1): GB landed, the Ausweis upload ended at
      // reconciliation_required, so the attempt finalized partial_success —
      // which still exports the applicant (documents are independent).
      const first = await acquireClaim(applicantId);
      expectRpcSuccess(await record(first.claimToken, applicantId, gbDocumentId, "GB", "success"));
      expectRpcSuccess(await record(first.claimToken, applicantId, identityDocumentId, "AE", "reconciliation_required"));
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: first.claimToken, p_status: "partial_success" }));
      expect(await workflowStatus(applicantId)).toBe("exported");

      const { rows: before } = await dbPool.query(
        "select * from public.applicant_zvoove_document_exports where applicant_document_id = $1",
        [identityDocumentId],
      );

      // Post-P1 attempt: the documents-only export skips identity_document
      // entirely and GB is already settled, so the orchestrator records
      // nothing and finalizes success.
      const second = await acquireClaim(applicantId);
      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: second.claimToken, p_status: "success" }));

      expect(await workflowStatus(applicantId)).toBe("exported");
      const { rows: attempts } = await dbPool.query(
        "select id, status from public.applicant_zvoove_export_attempts where applicant_id = $1 order by created_at",
        [applicantId],
      );
      expect(attempts.map((a) => a.status)).toEqual(["partial_success", "success"]);

      const { rows: after } = await dbPool.query(
        "select * from public.applicant_zvoove_document_exports where applicant_document_id = $1",
        [identityDocumentId],
      );
      expect(after).toEqual(before);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ status: "reconciliation_required", document_route: "AE", reconciliation_resolved_at: null, reconciliation_resolved_by: null });

      // The historical audit record stays readable through the Office
      // attempt-detail RPC.
      const detail = expectRpcSuccess(
        await client.rpc("office_get_zvoove_export_attempt", { p_attempt_id: first.attemptId, p_office_branch: "Mannheim" }),
      ) as { attempt: Record<string, unknown> }[];
      const documents = detail[0].attempt.documents as Record<string, unknown>[];
      expect(documents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ document_type: "identity_document", document_route: "AE", status: "reconciliation_required" }),
          expect.objectContaining({ document_type: "infection_protection_instruction", document_route: "GB", status: "success" }),
        ]),
      );
    });
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("retired identity_document tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
