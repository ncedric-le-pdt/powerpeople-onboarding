import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const DOCUMENT_BUCKET = "applicant-documents";

type PreparedUpload = { documentId: string; storagePath: string };

describe.skipIf(!hasIsolatedTestEnvironment)("Office document review", () => {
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

  /** Creates an EU applicant with one seeded, uploaded (reviewable) identity_document. */
  async function applicantWithUploadedDocument(): Promise<{ applicantId: string; documentId: string; requirementId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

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

  async function uploadReplacement(
    applicantId: string,
    requirementId: string,
    replacedDocumentId: string,
  ): Promise<PreparedUpload> {
    const fixture = tinyPngFixture();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "replacement.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: replacedDocumentId,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_replacement", {
        p_applicant_id: applicantId,
        p_new_document_id: prep.document_id,
        p_replaced_document_id: replacedDocumentId,
      }),
    );
    return { documentId: prep.document_id, storagePath: prep.storage_path };
  }

  describe("office_verify_applicant_document", () => {
    test("a valid uploaded document is verified, with verified_at and reviewed_by recorded", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();

      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
        }),
      );

      const { data: row } = await client
        .from("applicant_documents")
        .select("status, verified_at, reviewed_by")
        .eq("id", documentId)
        .single();
      expect(row!.status).toBe("verified");
      expect(row!.verified_at).not.toBeNull();
      expect(row!.reviewed_by).toBe(officeUserId);
    });

    test("wrong applicant id is rejected as not found (P0002) — no cross-applicant mutation", async () => {
      const { documentId } = await applicantWithUploadedDocument();
      const { applicantId: otherApplicantId } = await createSyntheticApplicant(client);
      tracker.track(otherApplicantId);

      const result = await client.rpc("office_verify_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: otherApplicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
      });
      expectRpcError(result, "P0002");

      const { data: row } = await client.from("applicant_documents").select("status").eq("id", documentId).single();
      expect(row!.status).toBe("uploaded");
    });

    test("an unknown document id is rejected with P0002", async () => {
      const { applicantId } = await applicantWithUploadedDocument();

      const result = await client.rpc("office_verify_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: ZERO_UUID,
        p_office_user_id: officeUserId,
      });
      expectRpcError(result, "P0002");
    });

    test("a superseded document cannot be verified (P0003)", async () => {
      const { applicantId, documentId, requirementId } = await applicantWithUploadedDocument();
      await uploadReplacement(applicantId, requirementId, documentId);

      const result = await client.rpc("office_verify_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
      });
      expectRpcError(result, "P0003");
    });

    test("an already-verified document cannot be verified again (P0003)", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
        }),
      );

      const result = await client.rpc("office_verify_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
      });
      expectRpcError(result, "P0003");
    });

    test("a rejected document cannot be moved back to verified (P0003) — chosen rule, not assumed", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf",
        }),
      );

      const result = await client.rpc("office_verify_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
      });
      expectRpcError(result, "P0003");
    });
  });

  describe("office_reject_applicant_document", () => {
    test("a valid rejection stores the trimmed reason, rejected_at, and rejected_by", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();

      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "  Bild ist unscharf  ",
        }),
      );

      const { data: row } = await client
        .from("applicant_documents")
        .select("status, rejected_at, rejection_reason, rejected_by")
        .eq("id", documentId)
        .single();
      expect(row!.status).toBe("rejected");
      expect(row!.rejected_at).not.toBeNull();
      expect(row!.rejection_reason).toBe("Bild ist unscharf");
      expect(row!.rejected_by).toBe(officeUserId);
    });

    test("an empty or whitespace-only reason is rejected with P0004", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_rejection_reason: "   ",
      });
      expectRpcError(result, "P0004");
    });

    test("a reason over 1000 characters is rejected with P0004", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_rejection_reason: "x".repeat(1001),
      });
      expectRpcError(result, "P0004");
    });

    test("a reason at exactly 1000 characters is accepted", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();

      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "x".repeat(1000),
        }),
      );
    });

    test("wrong applicant id is rejected as not found (P0002) — no cross-applicant mutation", async () => {
      const { documentId } = await applicantWithUploadedDocument();
      const { applicantId: otherApplicantId } = await createSyntheticApplicant(client);
      tracker.track(otherApplicantId);

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: otherApplicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_rejection_reason: "x",
      });
      expectRpcError(result, "P0002");
    });

    test("an unknown document id is rejected with P0002", async () => {
      const { applicantId } = await applicantWithUploadedDocument();

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: ZERO_UUID,
        p_office_user_id: officeUserId,
        p_rejection_reason: "x",
      });
      expectRpcError(result, "P0002");
    });

    test("a superseded document cannot be rejected (P0003)", async () => {
      const { applicantId, documentId, requirementId } = await applicantWithUploadedDocument();
      await uploadReplacement(applicantId, requirementId, documentId);

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_rejection_reason: "x",
      });
      expectRpcError(result, "P0003");
    });

    test("an already-rejected document cannot be rejected again (P0003)", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "first reason",
        }),
      );

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_rejection_reason: "second reason",
      });
      expectRpcError(result, "P0003");
    });

    test("a verified document cannot be rejected (P0003)", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
        }),
      );

      const result = await client.rpc("office_reject_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_rejection_reason: "x",
      });
      expectRpcError(result, "P0003");
    });
  });

  describe("replacement flow and history (office_get_applicant_document_history)", () => {
    test("a rejected-then-replaced document becomes superseded, the replacement becomes current, and history preserves the original with its reason", async () => {
      const { applicantId, documentId, requirementId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unscharf",
        }),
      );

      const replacement = await uploadReplacement(applicantId, requirementId, documentId);

      // Old document remains in the database, unmodified in content, now superseded.
      const { data: oldRow } = await client
        .from("applicant_documents")
        .select("status, rejection_reason")
        .eq("id", documentId)
        .single();
      expect(oldRow!.status).toBe("superseded");
      expect(oldRow!.rejection_reason).toBe("Bild ist unscharf");

      // The current-state RPC (Ticket 5.13.2C, unchanged) shows only the replacement.
      const current = expectRpcSuccess(
        await client.rpc("office_get_applicant_documents", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as { requirement_id: string; document_id: string | null; status: string | null }[];
      const currentIdentity = current.find((row) => row.requirement_id === requirementId);
      expect(currentIdentity!.document_id).toBe(replacement.documentId);
      expect(currentIdentity!.status).toBe("uploaded");

      // History shows exactly the superseded original, with its reason preserved.
      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_history", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as { document_id: string; status: string; rejection_reason: string | null }[];
      expect(history).toHaveLength(1);
      expect(history[0].document_id).toBe(documentId);
      expect(history[0].status).toBe("superseded");
      expect(history[0].rejection_reason).toBe("Bild ist unscharf");

      // Office can now review the replacement.
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: replacement.documentId,
          p_office_user_id: officeUserId,
        }),
      );
    });

    test("history is empty for an applicant with no replaced documents", async () => {
      const { applicantId } = await applicantWithUploadedDocument();

      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_history", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      );
      expect(history).toEqual([]);
    });

    test("a rejected-but-not-yet-replaced document is not in history — it's still current", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocument();
      expectRpcSuccess(
        await client.rpc("office_reject_applicant_document", {
          p_office_branch: "Mannheim",
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "x",
        }),
      );

      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_history", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      );
      expect(history).toEqual([]);
    });

    test("history never returns storage_path", async () => {
      const { applicantId, documentId, requirementId } = await applicantWithUploadedDocument();
      await uploadReplacement(applicantId, requirementId, documentId);

      const history = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_history", { p_office_branch: "Mannheim", p_applicant_id: applicantId }),
      ) as Record<string, unknown>[];
      expect(history.length).toBeGreaterThan(0);
      for (const row of history) {
        expect(Object.keys(row)).not.toContain("storage_path");
      }
    });

    test("an unknown applicant id is rejected with P0002", async () => {
      const result = await client.rpc("office_get_applicant_document_history", { p_office_branch: "Mannheim", p_applicant_id: ZERO_UUID });
      expectRpcError(result, "P0002");
    });
  });

  describe("secure download (real Storage signing)", () => {
    test("a real signed URL can be created for an uploaded document's storage_path", async () => {
      const { storagePath } = await (async () => {
        const { applicantId, requirementId } = await applicantWithUploadedDocument();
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
        return { storagePath: prep.storage_path };
      })();

      const { data, error } = await client.storage.from(DOCUMENT_BUCKET).createSignedUrl(storagePath, 300, {
        download: true,
      });

      expect(error).toBeNull();
      expect(data!.signedUrl).toContain("token=");
    });

    test("the Storage bucket is not public", async () => {
      const { data } = await client.storage.getBucket(DOCUMENT_BUCKET);
      expect(data!.public).toBe(false);
    });
  });
});
