import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  saveValidAddress,
  saveValidAdditionalInfo,
  saveValidBankDetails,
  saveValidEmployment,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";
import { generateResumeToken, generateResumeTokenId, hashResumeToken } from "@/lib/applicants/tokens";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

function futureExpiry(days = 3): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

describe.skipIf(!hasIsolatedTestEnvironment)("document reminder workflow", () => {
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

  async function freshEuApplicant() {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    return { applicantId, email };
  }

  async function requirementIdFor(applicantId: string, documentType: string): Promise<string> {
    const { data } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", documentType)
      .single();
    return data!.id as string;
  }

  async function uploadAndConfirm(applicantId: string, requirementId: string): Promise<string> {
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
    ) as { document_id: string; storage_path: string }[];
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    await client.rpc("confirm_document_upload", {
      p_applicant_id: applicantId,
      p_document_id: prep[0].document_id,
    });
    return prep[0].document_id;
  }

  async function submitApplicant(applicantId: string) {
    expectRpcSuccess(await saveValidAddress(client, applicantId));
    expectRpcSuccess(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(client, applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
    await uploadAndConfirm(applicantId, await requirementIdFor(applicantId, "identity_document"));
    await uploadAndConfirm(applicantId, await requirementIdFor(applicantId, "infection_protection_instruction"));
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
  }

  // -----------------------------------------------------------------
  // create_applicant_reminder_recovery_token / consume (redirect_target)
  // -----------------------------------------------------------------
  describe("create_applicant_reminder_recovery_token", () => {
    test("issues a token directly by applicant_id, no email lookup, and consumption redirects to documents", async () => {
      const { applicantId } = await freshEuApplicant();
      const rawToken = generateResumeToken();
      const tokenHash = hashResumeToken(rawToken);

      const created = expectRpcSuccess(
        await client.rpc("create_applicant_reminder_recovery_token", {
          p_applicant_id: applicantId,
          p_token_hash: tokenHash,
          p_expires_at: futureExpiry(),
        }),
      ) as { recovery_token_id: string }[];
      expect(created[0].recovery_token_id).toBeTruthy();

      const consumed = expectRpcSuccess(
        await client.rpc("consume_applicant_recovery_token", {
          p_token_hash: tokenHash,
          p_new_resume_token_id: generateResumeTokenId(),
          p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
        }),
      ) as { redirect_target: string | null }[];
      expect(consumed[0].redirect_target).toBe("documents");
    });

    test("a self-service (email-based) token still has redirect_target null — existing behavior unchanged", async () => {
      const { email } = await freshEuApplicant();
      const rawToken = generateResumeToken();
      const tokenHash = hashResumeToken(rawToken);

      await client.rpc("create_applicant_recovery_token", {
        p_normalized_email: email.toLowerCase(),
        p_token_hash: tokenHash,
        p_expires_at: futureExpiry(1 / 24 / 2), // 30 minutes, matching the self-service lifetime
      });

      const consumed = expectRpcSuccess(
        await client.rpc("consume_applicant_recovery_token", {
          p_token_hash: tokenHash,
          p_new_resume_token_id: generateResumeTokenId(),
          p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
        }),
      ) as { redirect_target: string | null }[];
      expect(consumed[0].redirect_target).toBeNull();
    });

    test("issuing a reminder token invalidates a prior unconsumed token for the same applicant", async () => {
      const { applicantId } = await freshEuApplicant();

      await client.rpc("create_applicant_reminder_recovery_token", {
        p_applicant_id: applicantId,
        p_token_hash: hashResumeToken(generateResumeToken()),
        p_expires_at: futureExpiry(),
      });
      await client.rpc("create_applicant_reminder_recovery_token", {
        p_applicant_id: applicantId,
        p_token_hash: hashResumeToken(generateResumeToken()),
        p_expires_at: futureExpiry(),
      });

      const { rows } = await dbPool.query(
        "select count(*)::int as n from public.applicant_recovery_tokens where applicant_id = $1 and consumed_at is null",
        [applicantId],
      );
      expect(rows[0].n).toBe(1);
    });

    test("an unknown applicant_id is rejected (P0002)", async () => {
      const result = await client.rpc("create_applicant_reminder_recovery_token", {
        p_applicant_id: "00000000-0000-0000-0000-000000000000",
        p_token_hash: hashResumeToken(generateResumeToken()),
        p_expires_at: futureExpiry(),
      });
      expectRpcError(result, "P0002");
    });

    test("anon cannot execute create_applicant_reminder_recovery_token", async () => {
      const { applicantId } = await freshEuApplicant();
      const anon = createTestAnonClient();
      const result = await anon.rpc("create_applicant_reminder_recovery_token", {
        p_applicant_id: applicantId,
        p_token_hash: hashResumeToken(generateResumeToken()),
        p_expires_at: futureExpiry(),
      });
      expectPermissionDenied(result);
    });
  });

  // -----------------------------------------------------------------
  // office_record_document_reminder
  // -----------------------------------------------------------------
  describe("office_record_document_reminder", () => {
    test("records an automatic reminder successfully", async () => {
      const { applicantId, email } = await freshEuApplicant();

      const result = expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: applicantId,
          p_sent_by: null,
          p_reminder_type: "automatic_reminder",
          p_recipient_email: email,
          p_missing_document_types: ["identity_document", "infection_protection_instruction"],
          p_recovery_token_id: null,
        }),
      ) as { reminder_id: string; sent_at: string }[];
      expect(result[0].reminder_id).toBeTruthy();
      expect(result[0].sent_at).toBeTruthy();
    });

    test("a second automatic reminder for the same applicant is rejected (P0003) — the database-level guarantee, not just an application check", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const second = await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });
      expectRpcError(second, "P0003");
    });

    test("two concurrent automatic-reminder recordings for the same applicant: exactly one succeeds", async () => {
      const { applicantId, email } = await freshEuApplicant();

      const [a, b] = await Promise.all([
        client.rpc("office_record_document_reminder", {
          p_applicant_id: applicantId,
          p_sent_by: null,
          p_reminder_type: "automatic_reminder",
          p_recipient_email: email,
          p_missing_document_types: ["identity_document"],
          p_recovery_token_id: null,
        }),
        client.rpc("office_record_document_reminder", {
          p_applicant_id: applicantId,
          p_sent_by: null,
          p_reminder_type: "automatic_reminder",
          p_recipient_email: email,
          p_missing_document_types: ["identity_document"],
          p_recovery_token_id: null,
        }),
      ]);

      const successes = [a, b].filter((r) => r.error === null);
      const failures = [a, b].filter((r) => r.error !== null);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0].error?.code).toBe("P0003");
    });

    test("manual reminders are never capped — repeated calls all succeed", async () => {
      const { applicantId, email } = await freshEuApplicant();

      for (let i = 0; i < 3; i += 1) {
        expectRpcSuccess(
          await client.rpc("office_record_document_reminder", {
            p_applicant_id: applicantId,
            p_sent_by: officeUserId,
            p_reminder_type: "office_missing_documents_request",
            p_recipient_email: email,
            p_missing_document_types: ["identity_document"],
            p_recovery_token_id: null,
          }),
        );
      }

      const { rows } = await dbPool.query(
        "select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1 and reminder_type = 'office_missing_documents_request'",
        [applicantId],
      );
      expect(rows[0].n).toBe(3);
    });

    test("an automatic reminder and a manual reminder for the same applicant can coexist", async () => {
      const { applicantId, email } = await freshEuApplicant();
      expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: applicantId,
          p_sent_by: null,
          p_reminder_type: "automatic_reminder",
          p_recipient_email: email,
          p_missing_document_types: ["identity_document"],
          p_recovery_token_id: null,
        }),
      );
      expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: applicantId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: email,
          p_missing_document_types: ["identity_document"],
          p_recovery_token_id: null,
        }),
      );

      const { rows } = await dbPool.query(
        "select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1",
        [applicantId],
      );
      expect(rows[0].n).toBe(2);
    });

    test("an invalid reminder_type is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "not_a_real_type",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");
    });

    test("an empty missing_document_types array is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: [],
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");
    });

    test("anon cannot execute office_record_document_reminder", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const anon = createTestAnonClient();
      const result = await anon.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });
      expectPermissionDenied(result);
    });
  });

  // -----------------------------------------------------------------
  // office_get_applicant_document_reminders
  // -----------------------------------------------------------------
  describe("office_get_applicant_document_reminders", () => {
    test("returns history newest first, resolving sent_by to the office user's name and leaving it null for automatic", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document", "infection_protection_instruction"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_applicant_id: applicantId }),
      ) as {
        reminder_type: string;
        sent_by_name: string | null;
        missing_document_types: string[];
      }[];

      expect(result).toHaveLength(2);
      expect(result[0].reminder_type).toBe("office_missing_documents_request");
      expect(result[0].sent_by_name).toBe("Test Office User");
      expect(result[0].missing_document_types).toEqual(["identity_document", "infection_protection_instruction"]);
      expect(result[1].reminder_type).toBe("automatic_reminder");
      expect(result[1].sent_by_name).toBeNull();
    });

    test("an applicant with no reminders returns an empty array, not an error", async () => {
      const { applicantId } = await freshEuApplicant();
      const result = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_applicant_id: applicantId }),
      );
      expect(result).toEqual([]);
    });

    test("an unknown applicant is rejected (P0002)", async () => {
      const result = await client.rpc("office_get_applicant_document_reminders", {
        p_applicant_id: "00000000-0000-0000-0000-000000000000",
      });
      expectRpcError(result, "P0002");
    });

    test("anon cannot execute office_get_applicant_document_reminders", async () => {
      const { applicantId } = await freshEuApplicant();
      const anon = createTestAnonClient();
      const result = await anon.rpc("office_get_applicant_document_reminders", { p_applicant_id: applicantId });
      expectPermissionDenied(result);
    });
  });

  // -----------------------------------------------------------------
  // Scoped post-submission re-upload: applicant_has_open_document_request /
  // applicant_open_document_request_requirement_ids, and the four
  // document-mutation RPCs' widened guard.
  // -----------------------------------------------------------------
  describe("scoped post-submission re-upload authorization", () => {
    test("applicant_has_open_document_request is false with no reminder ever sent", async () => {
      const { applicantId } = await freshEuApplicant();
      const requirementId = await requirementIdFor(applicantId, "identity_document");

      const result = expectRpcSuccess(
        await client.rpc("applicant_has_open_document_request", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
        }),
      );
      expect(result).toBe(false);
    });

    test("applicant_has_open_document_request is true once requested and unfulfilled, false again once verified", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const requirementId = await requirementIdFor(applicantId, "identity_document");

      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const open = expectRpcSuccess(
        await client.rpc("applicant_has_open_document_request", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
        }),
      );
      expect(open).toBe(true);

      const documentId = await uploadAndConfirm(applicantId, requirementId);
      await client.rpc("office_verify_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
      });

      const afterVerified = expectRpcSuccess(
        await client.rpc("applicant_has_open_document_request", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
        }),
      );
      expect(afterVerified).toBe(false);
    });

    test("applicant_open_document_request_requirement_ids returns exactly the requested, still-open requirement", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const identityRequirementId = await requirementIdFor(applicantId, "identity_document");
      const infectionRequirementId = await requirementIdFor(applicantId, "infection_protection_instruction");

      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("applicant_open_document_request_requirement_ids", { p_applicant_id: applicantId }),
      ) as { requirement_id: string }[];
      expect(result.map((r) => r.requirement_id)).toEqual([identityRequirementId]);
      expect(result.map((r) => r.requirement_id)).not.toContain(infectionRequirementId);
    });

    test("a submitted applicant with an open request can upload for that exact requirement", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await submitApplicant(applicantId);

      // Office finds the uploaded identity_document unsatisfactory during
      // review and rejects it via the real review RPC (documents remain
      // in 'uploaded' status, not yet verified, right after submission —
      // see uploadAndConfirm, which never verifies).
      const { data: existingDoc } = await client
        .from("applicant_documents")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "identity_document")
        .single();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: existingDoc!.id,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf, bitte erneut hochladen.",
        }),
      );

      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const requirementId = await requirementIdFor(applicantId, "identity_document");
      const fixture = tinyPngFixture();
      const result = await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      });
      expectRpcSuccess(result);
    });

    test("a submitted applicant with NO open request is still rejected for that requirement (P0003) — the exception is scoped, not a blanket unlock", async () => {
      const { applicantId } = await freshEuApplicant();
      await submitApplicant(applicantId);

      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
      const fixture = tinyPngFixture();
      const result = await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      });
      expectRpcError(result, "P0003");
    });

    test("a completed applicant is still fully rejected, even with an open request — the exception applies only to 'submitted'", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await submitApplicant(applicantId);
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });
      await dbPool.query("update public.applicants set status = 'completed' where id = $1", [applicantId]);

      const requirementId = await requirementIdFor(applicantId, "identity_document");
      const fixture = tinyPngFixture();
      const result = await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      });
      expectRpcError(result, "P0003");
    });

    test("an in_progress applicant is unaffected — full upload access exactly as before this migration", async () => {
      const { applicantId } = await freshEuApplicant();
      const requirementId = await requirementIdFor(applicantId, "identity_document");
      const fixture = tinyPngFixture();
      const result = await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      });
      expectRpcSuccess(result);
    });

    test("confirm_document_upload, supersede_document, and confirm_document_replacement all honor the same scoped exception", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await submitApplicant(applicantId);

      const { data: existingDoc } = await client
        .from("applicant_documents")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "identity_document")
        .single();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: existingDoc!.id,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf, bitte erneut hochladen.",
        }),
      );
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const requirementId = await requirementIdFor(applicantId, "identity_document");
      const fixture = tinyPngFixture();

      // prepare + confirm (new document)
      const prep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: fixture.filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: null,
        }),
      ) as { document_id: string; storage_path: string }[];
      await uploadTinyFixture(client, prep[0].storage_path);
      tracker.trackStoragePath(prep[0].storage_path);
      expectRpcSuccess(
        await client.rpc("confirm_document_upload", {
          p_applicant_id: applicantId,
          p_document_id: prep[0].document_id,
        }),
      );

      // supersede_document
      expectRpcSuccess(
        await client.rpc("supersede_document", {
          p_applicant_id: applicantId,
          p_document_id: prep[0].document_id,
        }),
      );

      // confirm_document_replacement: prepare a replacement for the
      // still-rejected original document, then confirm the swap.
      const replacementPrep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: fixture.filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: existingDoc!.id,
        }),
      ) as { document_id: string; storage_path: string }[];
      await uploadTinyFixture(client, replacementPrep[0].storage_path);
      tracker.trackStoragePath(replacementPrep[0].storage_path);
      expectRpcSuccess(
        await client.rpc("confirm_document_replacement", {
          p_applicant_id: applicantId,
          p_new_document_id: replacementPrep[0].document_id,
          p_replaced_document_id: existingDoc!.id,
        }),
      );
    });
  });

  // -----------------------------------------------------------------
  // internal_list_automatic_reminder_candidates
  // -----------------------------------------------------------------
  describe("internal_list_automatic_reminder_candidates", () => {
    async function backdateCreatedAt(applicantId: string, hoursAgo: number) {
      await dbPool.query("update public.applicants set created_at = now() - interval '1 hour' * $2 where id = $1", [
        applicantId,
        hoursAgo,
      ]);
    }

    test("an applicant created less than 48 hours ago is not a candidate", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateCreatedAt(applicantId, 47);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates"),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an in_progress applicant created 48+ hours ago is a candidate", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateCreatedAt(applicantId, 49);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates"),
      ) as { applicant_id: string; email: string; current_status: string | null; is_eu_citizen: boolean | null }[];
      const candidate = result.find((r) => r.applicant_id === applicantId);
      expect(candidate).toBeDefined();
      expect(candidate!.is_eu_citizen).toBe(true);
    });

    test("a submitted applicant is never a candidate, however old", async () => {
      const { applicantId } = await freshEuApplicant();
      await submitApplicant(applicantId);
      await backdateCreatedAt(applicantId, 200);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates"),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an applicant who already received an automatic reminder is never a candidate again", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateCreatedAt(applicantId, 49);
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates"),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an applicant with only a manual reminder on file is still a candidate for the automatic one", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateCreatedAt(applicantId, 49);
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates"),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("anon cannot execute internal_list_automatic_reminder_candidates", async () => {
      const anon = createTestAnonClient();
      const result = await anon.rpc("internal_list_automatic_reminder_candidates");
      expectPermissionDenied(result);
    });
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("document reminder workflow RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
