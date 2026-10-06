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
  saveValidEmploymentV2,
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
    expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(client, applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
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

    test("issuing a reminder token keeps earlier reminder tokens valid, but still retires a prior self-service token", async () => {
      const { applicantId } = await freshEuApplicant();

      const selfService = hashResumeToken(generateResumeToken());
      const { rows: applicant } = await dbPool.query("select email from public.applicants where id = $1", [applicantId]);
      expectRpcSuccess(
        await client.rpc("create_applicant_recovery_token", {
          p_normalized_email: applicant[0].email.toLowerCase(),
          p_token_hash: selfService,
          p_expires_at: futureExpiry(1 / 24 / 2),
        }),
      );
      for (let i = 0; i < 2; i++) {
        await client.rpc("create_applicant_reminder_recovery_token", {
          p_applicant_id: applicantId,
          p_token_hash: hashResumeToken(generateResumeToken()),
          p_expires_at: futureExpiry(),
        });
      }

      const { rows } = await dbPool.query(
        "select redirect_target, count(*)::int as n from public.applicant_recovery_tokens where applicant_id = $1 and consumed_at is null group by 1",
        [applicantId],
      );
      // Both reminder tokens live; the self-service token was retired.
      expect(rows).toEqual([{ redirect_target: "documents", n: 2 }]);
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
  // office_record_document_reminder — manual-only now (see the
  // migration's own header for why: the automatic path uses
  // claim_automatic_document_reminder/finalize_automatic_document_reminder
  // instead, tested separately below).
  // -----------------------------------------------------------------
  describe("office_record_document_reminder", () => {
    test("records a manual reminder successfully, immediately as 'sent'", async () => {
      const { applicantId, email } = await freshEuApplicant();

      const result = expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit", "infection_protection_instruction"],
          p_recovery_token_id: null,
        }),
      ) as { reminder_id: string; sent_at: string }[];
      expect(result[0].reminder_id).toBeTruthy();
      expect(result[0].sent_at).toBeTruthy();

      const { rows } = await dbPool.query(
        "select status from public.applicant_document_reminders where id = $1",
        [result[0].reminder_id],
      );
      expect(rows[0].status).toBe("sent");
    });

    test("manual reminders are never capped — repeated calls all succeed", async () => {
      const { applicantId, email } = await freshEuApplicant();

      for (let i = 0; i < 3; i += 1) {
        expectRpcSuccess(
          await client.rpc("office_record_document_reminder", {
            p_office_branch: "Mannheim",
            p_applicant_id: applicantId,
            p_sent_by: officeUserId,
            p_reminder_type: "office_missing_documents_request",
            p_recipient_email: email,
            p_missing_document_types: ["residence_permit"],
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

    test("'automatic_reminder' is rejected (P0004) — that path only goes through claim_automatic_document_reminder now", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: null,
        p_reminder_type: "automatic_reminder",
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");
    });

    test("an invalid reminder_type is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "not_a_real_type",
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");
    });

    test("an empty missing_document_types array is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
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
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
        p_recovery_token_id: null,
      });
      expectPermissionDenied(result);
    });
  });

  // -----------------------------------------------------------------
  // claim_automatic_document_reminder / finalize_automatic_document_reminder
  // -----------------------------------------------------------------
  describe("claim_automatic_document_reminder / finalize_automatic_document_reminder", () => {
    async function claim(
      applicantId: string,
      email: string,
      category: "standard" | "infection_protection" = "standard",
    ): Promise<string | null> {
      const result = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: category,
          p_recipient_email: email,
          p_missing_document_types: [
            category === "infection_protection" ? "infection_protection_instruction" : "residence_permit",
          ],
        }),
      ) as { reminder_id: string }[];
      return result[0]?.reminder_id ?? null;
    }

    async function statusOf(
      reminderId: string,
    ): Promise<{ status: string; sent_at: string | null; reminder_category: string }> {
      const { rows } = await dbPool.query(
        "select status, sent_at, reminder_category from public.applicant_document_reminders where id = $1",
        [reminderId],
      );
      return rows[0];
    }

    test("claiming reserves a 'claimed' row with no sent_at yet", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const reminderId = await claim(applicantId, email);
      expect(reminderId).toBeTruthy();

      const row = await statusOf(reminderId!);
      expect(row.status).toBe("claimed");
      expect(row.sent_at).toBeNull();
    });

    test("finalizing as 'sent' sets sent_at and the recovery_token_id", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const reminderId = await claim(applicantId, email);

      const minted = await client.rpc("create_applicant_reminder_recovery_token", {
        p_applicant_id: applicantId,
        p_token_hash: hashResumeToken(generateResumeToken()),
        p_expires_at: futureExpiry(),
      });
      const recoveryTokenId = (minted.data as { recovery_token_id: string }[])[0].recovery_token_id;

      expectRpcSuccess(
        await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
          p_reminder_id: reminderId,
          p_status: "sent",
          p_recovery_token_id: recoveryTokenId,
        }),
      );

      const { rows } = await dbPool.query(
        "select status, sent_at, recovery_token_id from public.applicant_document_reminders where id = $1",
        [reminderId],
      );
      expect(rows[0].status).toBe("sent");
      expect(rows[0].sent_at).toBeTruthy();
      expect(rows[0].recovery_token_id).toBe(recoveryTokenId);
    });

    test("finalizing as 'failed' leaves sent_at null", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const reminderId = await claim(applicantId, email);

      expectRpcSuccess(
        await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
          p_reminder_id: reminderId,
          p_status: "failed",
          p_recovery_token_id: null,
        }),
      );

      const row = await statusOf(reminderId!);
      expect(row.status).toBe("failed");
      expect(row.sent_at).toBeNull();
    });

    test("a second claim attempt while the first is still 'claimed' is rejected — returns no row, not an error", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const first = await claim(applicantId, email);
      expect(first).toBeTruthy();

      const second = await claim(applicantId, email);
      expect(second).toBeNull();
    });

    test("once finalized 'sent', no future claim ever succeeds again for that applicant", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const first = await claim(applicantId, email);
      await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: first,
        p_status: "sent",
        p_recovery_token_id: null,
      });

      const second = await claim(applicantId, email);
      expect(second).toBeNull();
    });

    test("once finalized 'failed', a fresh claim succeeds again — the retry this design exists to allow", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const first = await claim(applicantId, email);
      await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: first,
        p_status: "failed",
        p_recovery_token_id: null,
      });

      const second = await claim(applicantId, email);
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
    });

    test("two concurrent claim attempts for the same applicant: exactly one succeeds — the database-level guarantee, not just an application check", async () => {
      const { applicantId, email } = await freshEuApplicant();

      const [a, b] = await Promise.all([claim(applicantId, email), claim(applicantId, email)]);
      const claimed = [a, b].filter((id) => id !== null);
      expect(claimed).toHaveLength(1);
    });

    test("a stale 'claimed' row (older than the staleness threshold) is reaped as 'failed' by the next claim attempt, which then succeeds", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const first = await claim(applicantId, email);

      // Simulate an abandoned claim: the process that claimed it crashed
      // before ever finalizing. No RPC can produce this state (finalize
      // is the only way to transition out of 'claimed') — direct SQL
      // backdating is the same established pattern this file already
      // uses for a state nothing else can construct.
      await dbPool.query(
        "update public.applicant_document_reminders set created_at = now() - interval '31 minutes' where id = $1",
        [first],
      );

      const second = await claim(applicantId, email);
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);

      const firstRow = await statusOf(first!);
      expect(firstRow.status).toBe("failed");
    });

    test("a fresh (non-stale) 'claimed' row is never reaped — only genuinely abandoned claims are", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const first = await claim(applicantId, email);

      const second = await claim(applicantId, email);
      expect(second).toBeNull();

      const firstRow = await statusOf(first!);
      expect(firstRow.status).toBe("claimed");
    });

    test("finalize with an invalid status is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const reminderId = await claim(applicantId, email);

      const result = await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: reminderId,
        p_status: "not_a_real_status",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");
    });

    test("finalizing an already-finalized (or nonexistent) reminder_id is rejected (P0002)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const reminderId = await claim(applicantId, email);
      await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: reminderId,
        p_status: "sent",
        p_recovery_token_id: null,
      });

      const second = await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: reminderId,
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectRpcError(second, "P0002");
    });

    test("claiming for an unknown applicant is rejected (P0002)", async () => {
      const result = await client.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
        p_applicant_id: "00000000-0000-0000-0000-000000000000",
        p_recipient_email: "a@example.invalid",
        p_missing_document_types: ["residence_permit"],
      });
      expectRpcError(result, "P0002");
    });

    test("claiming with an empty missing_document_types array is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
        p_applicant_id: applicantId,
        p_recipient_email: email,
        p_missing_document_types: [],
      });
      expectRpcError(result, "P0004");
    });

    test("anon cannot execute claim_automatic_document_reminder or finalize_automatic_document_reminder", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const anon = createTestAnonClient();
      expectPermissionDenied(
        await anon.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
          p_applicant_id: applicantId,
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      );
      expectPermissionDenied(
        await anon.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
          p_reminder_id: "00000000-0000-0000-0000-000000000000",
          p_status: "sent",
          p_recovery_token_id: null,
        }),
      );
    });
  });

  // -----------------------------------------------------------------
  // office_get_applicant_document_reminders
  // -----------------------------------------------------------------
  describe("office_get_applicant_document_reminders", () => {
    test("returns history newest first, resolving sent_by to the office user's name and leaving it null for automatic, including status", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const claimed = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
          p_applicant_id: applicantId,
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];
      await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: claimed[0].reminder_id,
        p_status: "sent",
        p_recovery_token_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit", "infection_protection_instruction"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as {
        reminder_type: string;
        status: string;
        sent_by_name: string | null;
        missing_document_types: string[];
        created_at: string;
        sent_at: string | null;
      }[];

      expect(result).toHaveLength(2);
      expect(result[0].reminder_type).toBe("office_missing_documents_request");
      expect(result[0].status).toBe("sent");
      expect(result[0].sent_by_name).toBe("Test Office User");
      expect(result[0].missing_document_types).toEqual(["residence_permit", "infection_protection_instruction"]);
      expect(result[1].reminder_type).toBe("automatic_reminder");
      expect(result[1].status).toBe("sent");
      expect(result[1].sent_by_name).toBeNull();
      expect(result[1].sent_at).toBeTruthy();
    });

    test("a still-'claimed' (not yet finalized) automatic attempt is visible too, with a null sent_at", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await client.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
        p_applicant_id: applicantId,
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
      });

      const result = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as { status: string; sent_at: string | null }[];

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe("claimed");
      expect(result[0].sent_at).toBeNull();
    });

    test("an applicant with no reminders returns an empty array, not an error", async () => {
      const { applicantId } = await freshEuApplicant();
      const result = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      );
      expect(result).toEqual([]);
    });

    test("an unknown applicant is rejected (P0002)", async () => {
      const result = await client.rpc("office_get_applicant_document_reminders", {
        p_office_branch: "Mannheim",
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
  // office_list_document_reminder_history (global, cross-applicant)
  // -----------------------------------------------------------------
  describe("office_list_document_reminder_history", () => {
    test("returns entries across multiple applicants, newest first, with applicant identity and sent_by resolved", async () => {
      const first = await freshEuApplicant();
      const second = await freshEuApplicant();

      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: first.applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: first.email,
        p_missing_document_types: ["residence_permit"],
        p_recovery_token_id: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: second.applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: second.email,
        p_missing_document_types: ["infection_protection_instruction"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("office_list_document_reminder_history", { p_office_branch: "Mannheim", p_page: 1, p_page_size: 25 }),
      ) as { items: { applicant_id: string; sent_by_name: string | null; status: string }[]; total_count: number }[];

      const { items, total_count } = result[0];
      expect(total_count).toBeGreaterThanOrEqual(2);
      const secondIndex = items.findIndex((item) => item.applicant_id === second.applicantId);
      const firstIndex = items.findIndex((item) => item.applicant_id === first.applicantId);
      expect(secondIndex).toBeGreaterThanOrEqual(0);
      expect(firstIndex).toBeGreaterThan(secondIndex);
      expect(items[secondIndex].sent_by_name).toBe("Test Office User");
      expect(items[secondIndex].status).toBe("sent");
    });

    test("includes automatic entries alongside manual ones, sent_by_name null for automatic", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const claimed = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
          p_applicant_id: applicantId,
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];
      await client.rpc("finalize_automatic_document_reminder", {
        p_expected_category: "standard",
        p_reminder_id: claimed[0].reminder_id,
        p_status: "sent",
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("office_list_document_reminder_history", { p_office_branch: "Mannheim", p_page: 1, p_page_size: 25 }),
      ) as { items: { applicant_id: string; reminder_type: string; sent_by_name: string | null }[] }[];

      const entry = result[0].items.find((item) => item.applicant_id === applicantId);
      expect(entry).toBeDefined();
      expect(entry!.reminder_type).toBe("automatic_reminder");
      expect(entry!.sent_by_name).toBeNull();
    });

    test("respects pagination (page_size limits items, total_count still reflects the full set)", async () => {
      const applicants = await Promise.all([freshEuApplicant(), freshEuApplicant(), freshEuApplicant()]);
      for (const applicant of applicants) {
        await client.rpc("office_record_document_reminder", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicant.applicantId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: applicant.email,
          p_missing_document_types: ["residence_permit"],
          p_recovery_token_id: null,
        });
      }

      const result = expectRpcSuccess(
        await client.rpc("office_list_document_reminder_history", { p_office_branch: "Mannheim", p_page: 1, p_page_size: 2 }),
      ) as { items: unknown[]; total_count: number }[];

      expect(result[0].items).toHaveLength(2);
      expect(result[0].total_count).toBeGreaterThanOrEqual(3);
    });

    test("an out-of-range page returns an empty items array, not an error", async () => {
      const result = expectRpcSuccess(
        await client.rpc("office_list_document_reminder_history", { p_office_branch: "Mannheim", p_page: 999999, p_page_size: 25 }),
      ) as { items: unknown[] }[];
      expect(result[0].items).toEqual([]);
    });

    test("page < 1 is rejected (P0004)", async () => {
      const result = await client.rpc("office_list_document_reminder_history", { p_office_branch: "Mannheim", p_page: 0, p_page_size: 25 });
      expectRpcError(result, "P0004");
    });

    test("page_size out of the 1-100 range is rejected (P0004)", async () => {
      const result = await client.rpc("office_list_document_reminder_history", { p_office_branch: "Mannheim", p_page: 1, p_page_size: 101 });
      expectRpcError(result, "P0004");
    });

    test("anon cannot execute office_list_document_reminder_history", async () => {
      const anon = createTestAnonClient();
      const result = await anon.rpc("office_list_document_reminder_history", { p_page: 1, p_page_size: 25 });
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
      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");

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
      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");

      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["infection_protection_instruction"],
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
        p_office_branch: "Mannheim",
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
      // A second, never-requested requirement alongside the requested one.
      expectRpcSuccess(await saveValidEmployment(client, applicantId, { currentStatus: "university_student" }));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
      const requestedRequirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
      const otherRequirementId = await requirementIdFor(applicantId, "university_enrollment_certificate");

      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["infection_protection_instruction"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("applicant_open_document_request_requirement_ids", { p_applicant_id: applicantId }),
      ) as { requirement_id: string }[];
      expect(result.map((r) => r.requirement_id)).toEqual([requestedRequirementId]);
      expect(result.map((r) => r.requirement_id)).not.toContain(otherRequirementId);
    });

    test("a submitted applicant with an open request can upload for that exact requirement", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await submitApplicant(applicantId);

      // Office finds the uploaded infection_protection_instruction unsatisfactory during
      // review and rejects it via the real review RPC (documents remain
      // in 'uploaded' status, not yet verified, right after submission —
      // see uploadAndConfirm, which never verifies).
      const { data: existingDoc } = await client
        .from("applicant_documents")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "infection_protection_instruction")
        .single();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: existingDoc!.id,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf, bitte erneut hochladen.",
        }),
      );

      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["infection_protection_instruction"],
        p_recovery_token_id: null,
      });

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
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["infection_protection_instruction"],
        p_recovery_token_id: null,
      });
      await dbPool.query("update public.applicants set status = 'completed' where id = $1", [applicantId]);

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

    test("an in_progress applicant is unaffected — full upload access exactly as before this migration", async () => {
      const { applicantId } = await freshEuApplicant();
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
      expectRpcSuccess(result);
    });

    test("confirm_document_upload, supersede_document, and confirm_document_replacement all honor the same scoped exception", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await submitApplicant(applicantId);

      const { data: existingDoc } = await client
        .from("applicant_documents")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "infection_protection_instruction")
        .single();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: existingDoc!.id,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf, bitte erneut hochladen.",
        }),
      );
      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["infection_protection_instruction"],
        p_recovery_token_id: null,
      });

      const requirementId = await requirementIdFor(applicantId, "infection_protection_instruction");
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
    // first_activity_at, not created_at (the corrected trigger — see the
    // migration's own header for why created_at was explicitly rejected
    // as an approximation).
    async function backdateFirstActivity(applicantId: string, hoursAgo: number) {
      await dbPool.query(
        "update public.applicants set first_activity_at = now() - interval '1 hour' * $2 where id = $1",
        [applicantId, hoursAgo],
      );
    }

    async function claimAndFinalize(
      applicantId: string,
      email: string,
      status: "sent" | "failed",
      category: "standard" | "infection_protection" = "standard",
    ) {
      const claimed = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: category,
          p_recipient_email: email,
          p_missing_document_types: [
            category === "infection_protection" ? "infection_protection_instruction" : "residence_permit",
          ],
        }),
      ) as { reminder_id: string }[];
      await client.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: claimed[0].reminder_id,
        p_expected_category: category,
        p_status: status,
        p_recovery_token_id: null,
      });
      return claimed[0].reminder_id as string;
    }

    async function statusOf(
      reminderId: string,
    ): Promise<{ status: string; sent_at: string | null; reminder_category: string }> {
      const { rows } = await dbPool.query(
        "select status, sent_at, reminder_category from public.applicant_document_reminders where id = $1",
        [reminderId],
      );
      return rows[0];
    }

    test("a freshly created applicant has first_activity_at set to (effectively) created_at", async () => {
      const { applicantId } = await freshEuApplicant();
      const { rows } = await dbPool.query(
        "select created_at, first_activity_at from public.applicants where id = $1",
        [applicantId],
      );
      expect(rows[0].first_activity_at).not.toBeNull();
      expect(new Date(rows[0].first_activity_at).getTime()).toBeCloseTo(new Date(rows[0].created_at).getTime(), -2);
    });

    test("an applicant whose first activity was less than 48 hours ago is not a candidate", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 47);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an in_progress applicant whose first activity was 48+ hours ago is a candidate", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string; email: string; current_status: string | null; is_eu_citizen: boolean | null }[];
      const candidate = result.find((r) => r.applicant_id === applicantId);
      expect(candidate).toBeDefined();
      expect(candidate!.is_eu_citizen).toBe(true);
    });

    // Ticket P1-A2 — the optional Sozialversicherungsnummer never affects
    // reminder candidacy, and is never part of a candidate row (which is
    // what the reminder e-mail is built from).
    test("social_security_number (NULL or supplied) never affects candidacy and never appears in a candidate row", async () => {
      const withoutNumber = await freshEuApplicant();
      const withNumber = await freshEuApplicant();
      expectRpcSuccess(
        await saveValidBankDetails(client, withNumber.applicantId, { socialSecurityNumber: "65170839J003" }),
      );
      await backdateFirstActivity(withoutNumber.applicantId, 49);
      await backdateFirstActivity(withNumber.applicantId, 49);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as Record<string, unknown>[];
      const ids = result.map((r) => r.applicant_id);
      expect(ids).toContain(withoutNumber.applicantId);
      expect(ids).toContain(withNumber.applicantId);
      for (const row of result) {
        expect(Object.keys(row).sort()).toEqual(["applicant_id", "current_status", "email", "is_eu_citizen"]);
      }
      expect(JSON.stringify(result)).not.toContain("65170839J003");
    });

    test("last_activity_at moving forward (subsequent activity) does not change first_activity_at or candidacy", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);
      // A subsequent save touches last_activity_at (see update_personal_data's
      // own convention) but must never touch first_activity_at.
      expectRpcSuccess(await saveValidAddress(client, applicantId));

      const { rows } = await dbPool.query("select first_activity_at from public.applicants where id = $1", [
        applicantId,
      ]);
      const hoursAgo = (Date.now() - new Date(rows[0].first_activity_at).getTime()) / (1000 * 60 * 60);
      expect(hoursAgo).toBeGreaterThan(48);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string; email: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    // P1-B changed this: a *recent* submission with missing documents is
    // now a candidate (see document-nachreichung.test.ts); a submission
    // older than the 14-day window still never is.
    test("a submitted applicant outside the 14-day submission window is never a candidate, however long ago their first activity was", async () => {
      const { applicantId } = await freshEuApplicant();
      await submitApplicant(applicantId);
      await backdateFirstActivity(applicantId, 400);
      await dbPool.query("update public.applicants set submitted_at = now() - interval '15 days' where id = $1", [
        applicantId,
      ]);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an applicant with a 'sent' automatic reminder on file is never a candidate again", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);
      await claimAndFinalize(applicantId, email, "sent");

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an applicant with a still-'claimed' (in-flight) automatic reminder is not a candidate — no second concurrent claim", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);
      await client.rpc("claim_automatic_document_reminder", {
        p_category: "standard",
        p_applicant_id: applicantId,
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
      });

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an applicant whose only automatic attempt 'failed' is still a candidate — this is exactly the retry path", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);
      await claimAndFinalize(applicantId, email, "failed");

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("an applicant with only a manual reminder on file is still a candidate for the automatic one", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);
      await client.rpc("office_record_document_reminder", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
        p_recovery_token_id: null,
      });

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("anon cannot execute internal_list_automatic_reminder_candidates", async () => {
      const anon = createTestAnonClient();
      const result = await anon.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" });
      expectPermissionDenied(result);
    });

    // -------------------------------------------------------------
    // infection_protection category: 7-day threshold, independent from
    // "standard" (T-REMINDER).
    // -------------------------------------------------------------
    test("an applicant whose first activity was less than 7 days ago is not an infection_protection candidate, even well past 48 hours", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 6 * 24 + 23); // 6 days 23 hours

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "infection_protection" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an in_progress applicant whose first activity was 7+ days ago is an infection_protection candidate", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 7 * 24 + 1);

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "infection_protection" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("an applicant 48+ hours old but under 7 days is a standard candidate but NOT an infection_protection candidate", async () => {
      const { applicantId } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 49);

      const standard = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      const infection = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "infection_protection" }),
      ) as { applicant_id: string }[];
      expect(standard.map((r) => r.applicant_id)).toContain(applicantId);
      expect(infection.map((r) => r.applicant_id)).not.toContain(applicantId);
    });

    test("an invalid category is rejected loudly (P0004), never silently returning zero candidates", async () => {
      const result = await client.rpc("internal_list_automatic_reminder_candidates", {
        p_category: "not_a_real_category",
      });
      expectRpcError(result, "P0004");
    });

    test("a 'sent' standard reminder does not block infection_protection candidacy for the same applicant", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 7 * 24 + 1);
      await claimAndFinalize(applicantId, email, "sent", "standard");

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "infection_protection" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("a 'sent' infection_protection reminder does not block standard candidacy for the same applicant", async () => {
      const { applicantId, email } = await freshEuApplicant();
      await backdateFirstActivity(applicantId, 7 * 24 + 1);
      await claimAndFinalize(applicantId, email, "sent", "infection_protection");

      const result = expectRpcSuccess(
        await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "standard" }),
      ) as { applicant_id: string }[];
      expect(result.map((r) => r.applicant_id)).toContain(applicantId);
    });

    test("claiming 'standard' and 'infection_protection' for the same applicant are independent — both succeed", async () => {
      const { applicantId, email } = await freshEuApplicant();

      const [standardId, infectionId] = await Promise.all([
        client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
        client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "infection_protection",
          p_recipient_email: email,
          p_missing_document_types: ["infection_protection_instruction"],
        }),
      ]);

      const standardRow = expectRpcSuccess(standardId) as { reminder_id: string }[];
      const infectionRow = expectRpcSuccess(infectionId) as { reminder_id: string }[];
      expect(standardRow[0].reminder_id).toBeTruthy();
      expect(infectionRow[0].reminder_id).toBeTruthy();
      expect(standardRow[0].reminder_id).not.toBe(infectionRow[0].reminder_id);
    });

    test("two concurrent claims for the same applicant AND the same category: exactly one wins (cross-category concurrency does not weaken this)", async () => {
      const { applicantId, email } = await freshEuApplicant();

      const [a, b] = await Promise.all([
        client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "infection_protection",
          p_recipient_email: email,
          p_missing_document_types: ["infection_protection_instruction"],
        }),
        client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "infection_protection",
          p_recipient_email: email,
          p_missing_document_types: ["infection_protection_instruction"],
        }),
      ]);
      const claimed = [a, b]
        .map((r) => (r.data as { reminder_id: string }[] | null)?.[0]?.reminder_id)
        .filter((id) => id !== undefined);
      expect(claimed).toHaveLength(1);
    });

    test("a stale 'standard' claim is reaped independently of an active 'infection_protection' claim for the same applicant", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const standardFirst = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];
      const infectionClaim = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "infection_protection",
          p_recipient_email: email,
          p_missing_document_types: ["infection_protection_instruction"],
        }),
      ) as { reminder_id: string }[];

      await dbPool.query(
        "update public.applicant_document_reminders set created_at = now() - interval '31 minutes' where id = $1",
        [standardFirst[0].reminder_id],
      );

      const standardSecond = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];
      expect(standardSecond[0].reminder_id).toBeTruthy();
      expect(standardSecond[0].reminder_id).not.toBe(standardFirst[0].reminder_id);

      // The infection_protection claim, untouched by the standard-only
      // reap, is still exactly where it was — still 'claimed', not reaped.
      const infectionRow = await statusOf(infectionClaim[0].reminder_id);
      expect(infectionRow.status).toBe("claimed");
    });

    test("finalize with a category that does not match the claimed row's own category is rejected (P0002) and the row is left unchanged", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const claimed = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];

      const result = await client.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: claimed[0].reminder_id,
        p_expected_category: "infection_protection",
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0002");

      const row = await statusOf(claimed[0].reminder_id);
      expect(row.status).toBe("claimed");
      expect(row.reminder_category).toBe("standard");
    });

    test("claim with an invalid category is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const result = await client.rpc("claim_automatic_document_reminder", {
        p_applicant_id: applicantId,
        p_category: "not_a_real_category",
        p_recipient_email: email,
        p_missing_document_types: ["residence_permit"],
      });
      expectRpcError(result, "P0004");
    });

    test("finalize with an invalid expected category is rejected (P0004)", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const claimed = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];

      const result = await client.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: claimed[0].reminder_id,
        p_expected_category: "not_a_real_category",
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");
    });

    test("a historical/manual reminder row defaults reminder_category to 'standard'", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const manual = expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
          p_recovery_token_id: null,
        }),
      ) as { reminder_id: string }[];

      const { rows } = await dbPool.query(
        "select reminder_category from public.applicant_document_reminders where id = $1",
        [manual[0].reminder_id],
      );
      expect(rows[0].reminder_category).toBe("standard");
    });
  });

  // -----------------------------------------------------------------
  // finalize_combined_automatic_document_reminders
  // -----------------------------------------------------------------
  describe("finalize_combined_automatic_document_reminders", () => {
    async function claimPair(applicantId: string, email: string) {
      const standard = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "standard",
          p_recipient_email: email,
          p_missing_document_types: ["residence_permit"],
        }),
      ) as { reminder_id: string }[];
      const infection = expectRpcSuccess(
        await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "infection_protection",
          p_recipient_email: email,
          p_missing_document_types: ["infection_protection_instruction"],
        }),
      ) as { reminder_id: string }[];
      return { standardId: standard[0].reminder_id as string, infectionId: infection[0].reminder_id as string };
    }

    async function rowState(
      reminderId: string,
    ): Promise<{ status: string; sent_at: string | null; recovery_token_id: string | null }> {
      const { rows } = await dbPool.query(
        "select status, sent_at, recovery_token_id from public.applicant_document_reminders where id = $1",
        [reminderId],
      );
      return rows[0];
    }

    test("A: two valid claimed rows for the same applicant finalize to sent together", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);

      const result = expectRpcSuccess(
        await client.rpc("finalize_combined_automatic_document_reminders", {
          p_standard_reminder_id: standardId,
          p_infection_reminder_id: infectionId,
          p_status: "sent",
          p_recovery_token_id: null,
        }),
      ) as { standard_reminder_id: string; infection_reminder_id: string }[];
      expect(result[0].standard_reminder_id).toBe(standardId);
      expect(result[0].infection_reminder_id).toBe(infectionId);

      const standardRow = await rowState(standardId);
      const infectionRow = await rowState(infectionId);
      expect(standardRow.status).toBe("sent");
      expect(standardRow.sent_at).toBeTruthy();
      expect(infectionRow.status).toBe("sent");
      expect(infectionRow.sent_at).toBeTruthy();
    });

    test("B: two valid claimed rows finalize to failed together", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);

      expectRpcSuccess(
        await client.rpc("finalize_combined_automatic_document_reminders", {
          p_standard_reminder_id: standardId,
          p_infection_reminder_id: infectionId,
          p_status: "failed",
          p_recovery_token_id: null,
        }),
      );

      const standardRow = await rowState(standardId);
      const infectionRow = await rowState(infectionId);
      expect(standardRow.status).toBe("failed");
      expect(standardRow.sent_at).toBeNull();
      expect(infectionRow.status).toBe("failed");
      expect(infectionRow.sent_at).toBeNull();
    });

    test("C: standard + infection reminder ids from DIFFERENT applicants — RPC fails, both rows remain claimed", async () => {
      const first = await freshEuApplicant();
      const second = await freshEuApplicant();
      const firstPair = await claimPair(first.applicantId, first.email);
      const secondPair = await claimPair(second.applicantId, second.email);

      const result = await client.rpc("finalize_combined_automatic_document_reminders", {
        p_standard_reminder_id: firstPair.standardId,
        p_infection_reminder_id: secondPair.infectionId,
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0002");

      expect((await rowState(firstPair.standardId)).status).toBe("claimed");
      expect((await rowState(secondPair.infectionId)).status).toBe("claimed");
    });

    test("D: wrong category/order (both ids from the same applicant, but swapped) — RPC fails, both rows remain claimed", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);

      // Swapped: the "standard" slot receives the infection_protection
      // row's id and vice versa — neither row actually matches the
      // category the parameter position requires.
      const result = await client.rpc("finalize_combined_automatic_document_reminders", {
        p_standard_reminder_id: infectionId,
        p_infection_reminder_id: standardId,
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0002");

      expect((await rowState(standardId)).status).toBe("claimed");
      expect((await rowState(infectionId)).status).toBe("claimed");
    });

    test("E: one row already finalized — RPC fails, the other remains claimed and the finalized row is unchanged", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);

      expectRpcSuccess(
        await client.rpc("finalize_automatic_document_reminder", {
          p_reminder_id: standardId,
          p_expected_category: "standard",
          p_status: "sent",
          p_recovery_token_id: null,
        }),
      );
      const standardBefore = await rowState(standardId);

      const result = await client.rpc("finalize_combined_automatic_document_reminders", {
        p_standard_reminder_id: standardId,
        p_infection_reminder_id: infectionId,
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0002");

      const standardAfter = await rowState(standardId);
      expect(standardAfter.status).toBe("sent");
      expect(standardAfter.sent_at).toEqual(standardBefore.sent_at);
      expect((await rowState(infectionId)).status).toBe("claimed");
    });

    test("F: invalid status — RPC fails, both rows remain claimed", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);

      const result = await client.rpc("finalize_combined_automatic_document_reminders", {
        p_standard_reminder_id: standardId,
        p_infection_reminder_id: infectionId,
        p_status: "not_a_real_status",
        p_recovery_token_id: null,
      });
      expectRpcError(result, "P0004");

      expect((await rowState(standardId)).status).toBe("claimed");
      expect((await rowState(infectionId)).status).toBe("claimed");
    });

    test("G: recovery_token_id is recorded identically on both rows", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);

      const minted = expectRpcSuccess(
        await client.rpc("create_applicant_reminder_recovery_token", {
          p_applicant_id: applicantId,
          p_token_hash: hashResumeToken(generateResumeToken()),
          p_expires_at: futureExpiry(),
        }),
      ) as { recovery_token_id: string }[];
      const tokenId = minted[0].recovery_token_id;

      expectRpcSuccess(
        await client.rpc("finalize_combined_automatic_document_reminders", {
          p_standard_reminder_id: standardId,
          p_infection_reminder_id: infectionId,
          p_status: "sent",
          p_recovery_token_id: tokenId,
        }),
      );

      const standardRow = await rowState(standardId);
      const infectionRow = await rowState(infectionId);
      expect(standardRow.recovery_token_id).toBe(tokenId);
      expect(infectionRow.recovery_token_id).toBe(tokenId);
    });

    test("anon cannot execute finalize_combined_automatic_document_reminders", async () => {
      const { applicantId, email } = await freshEuApplicant();
      const { standardId, infectionId } = await claimPair(applicantId, email);
      const anon = createTestAnonClient();
      const result = await anon.rpc("finalize_combined_automatic_document_reminders", {
        p_standard_reminder_id: standardId,
        p_infection_reminder_id: infectionId,
        p_status: "sent",
        p_recovery_token_id: null,
      });
      expectPermissionDenied(result);
    });
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("document reminder workflow RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
