import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("document upload lifecycle", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  async function euApplicantWithRequirement(documentType = "infection_protection_instruction") {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id, max_files")
      .eq("applicant_id", applicantId)
      .eq("document_type", documentType);
    return { applicantId, requirementId: reqs![0].id as string, maxFiles: reqs![0].max_files as number };
  }

  test("prepare_document_upload generates a unique storage path and pending_upload row", async () => {
    const { applicantId, requirementId } = await euApplicantWithRequirement();
    const fixture = tinyPngFixture();

    const result = await client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: fixture.filename,
      p_mime_type: fixture.mimeType,
      p_file_size: fixture.fileSize,
      p_replaced_document_id: null,
    });
    const [{ document_id: documentId, storage_path: storagePath }] = expectRpcSuccess(result) as {
      document_id: string;
      storage_path: string;
    }[];

    expect(documentId).toBeTruthy();
    expect(storagePath).toContain(applicantId);
    expect(storagePath).toContain(requirementId);
    expect(storagePath.endsWith(".png")).toBe(true);

    const { data: docRow } = await client
      .from("applicant_documents")
      .select("status")
      .eq("id", documentId)
      .single();
    expect(docRow?.status).toBe("pending_upload");
  });

  test("full lifecycle: prepare -> upload to Storage -> confirm -> uploaded", async () => {
    const { applicantId, requirementId } = await euApplicantWithRequirement();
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

    const confirmResult = await client.rpc("confirm_document_upload", {
      p_applicant_id: applicantId,
      p_document_id: prep.document_id,
    });
    expectRpcSuccess(confirmResult);

    const { data: docRow } = await client
      .from("applicant_documents")
      .select("status, uploaded_at")
      .eq("id", prep.document_id)
      .single();
    expect(docRow?.status).toBe("uploaded");
    expect(docRow?.uploaded_at).toBeTruthy();
  });

  test("replacement: confirm_document_replacement supersedes the old document, new one becomes uploaded", async () => {
    const { applicantId, requirementId } = await euApplicantWithRequirement();
    const fixture = tinyPngFixture();

    // Upload and confirm the original.
    const original = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, original.storage_path);
    tracker.trackStoragePath(original.storage_path);
    await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: original.document_id });

    // Prepare + upload + confirm the replacement.
    const replacement = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "replacement.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: original.document_id,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, replacement.storage_path);
    tracker.trackStoragePath(replacement.storage_path);

    const replaceResult = await client.rpc("confirm_document_replacement", {
      p_applicant_id: applicantId,
      p_new_document_id: replacement.document_id,
      p_replaced_document_id: original.document_id,
    });
    expectRpcSuccess(replaceResult);

    const { data: rows } = await client
      .from("applicant_documents")
      .select("id, status")
      .in("id", [original.document_id, replacement.document_id]);
    const byId = Object.fromEntries((rows ?? []).map((r) => [r.id, r.status]));
    expect(byId[original.document_id]).toBe("superseded");
    expect(byId[replacement.document_id]).toBe("uploaded");

    // No duplicate *active* document for the requirement — only the
    // replacement counts as active (uploaded); the original is
    // superseded, which is excluded from ACTIVE_STATUSES-equivalent
    // counting at the DB layer too (prepare_document_upload's own
    // active-count query excludes superseded).
    const { data: active } = await client
      .from("applicant_documents")
      .select("id")
      .eq("requirement_id", requirementId)
      .in("status", ["pending_upload", "uploaded", "verified"]);
    expect(active).toHaveLength(1);
    expect(active?.[0]?.id).toBe(replacement.document_id);
  });

  test("supersede_document marks a document superseded directly", async () => {
    const { applicantId, requirementId } = await euApplicantWithRequirement();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "to-supersede.png",
        p_mime_type: "image/png",
        p_file_size: 500,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string };

    const result = await client.rpc("supersede_document", {
      p_applicant_id: applicantId,
      p_document_id: prep.document_id,
    });
    expectRpcSuccess(result);

    const { data } = await client
      .from("applicant_documents")
      .select("status")
      .eq("id", prep.document_id)
      .single();
    expect(data?.status).toBe("superseded");
  });

  test("maxFiles is enforced — the (maxFiles+1)th prepare is rejected", async () => {
    const { applicantId, requirementId, maxFiles } = await euApplicantWithRequirement("infection_protection_instruction");
    expect(maxFiles).toBe(1);

    for (let i = 0; i < maxFiles; i++) {
      const result = await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: `file-${i}.png`,
        p_mime_type: "image/png",
        p_file_size: 500,
        p_replaced_document_id: null,
      });
      expectRpcSuccess(result);
    }

    const overLimit = await client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: "one-too-many.png",
      p_mime_type: "image/png",
      p_file_size: 500,
      p_replaced_document_id: null,
    });
    expectRpcError(overLimit, "P0003");
  });

  test("wrong applicant/requirement combination is rejected (P0002)", async () => {
    const first = await euApplicantWithRequirement();
    const second = await euApplicantWithRequirement();

    const result = await client.rpc("prepare_document_upload", {
      p_applicant_id: first.applicantId,
      p_requirement_id: second.requirementId, // belongs to a different applicant
      p_original_filename: "mismatch.png",
      p_mime_type: "image/png",
      p_file_size: 500,
      p_replaced_document_id: null,
    });
    expectRpcError(result, "P0002");
  });

  test("obsolete/inapplicable requirement id is rejected the same as not-found (P0002)", async () => {
    const { applicantId } = await euApplicantWithRequirement();
    const result = await client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: "00000000-0000-0000-0000-000000000000",
      p_original_filename: "ghost.png",
      p_mime_type: "image/png",
      p_file_size: 500,
      p_replaced_document_id: null,
    });
    expectRpcError(result, "P0002");
  });

  test("submitted applicant is rejected for new prepares (P0003)", async () => {
    const { applicantId, requirementId } = await euApplicantWithRequirement();
    await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [applicantId]);

    const result = await client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: "after-submit.png",
      p_mime_type: "image/png",
      p_file_size: 500,
      p_replaced_document_id: null,
    });
    expectRpcError(result, "P0003");
  });

  test("missing applicant is rejected (P0002)", async () => {
    const result = await client.rpc("prepare_document_upload", {
      p_applicant_id: "00000000-0000-0000-0000-000000000000",
      p_requirement_id: "00000000-0000-0000-0000-000000000000",
      p_original_filename: "ghost.png",
      p_mime_type: "image/png",
      p_file_size: 500,
      p_replaced_document_id: null,
    });
    expectRpcError(result, "P0002");
  });

  test("anon cannot execute any document upload-lifecycle RPC", async () => {
    const { applicantId, requirementId } = await euApplicantWithRequirement();
    const anon = createTestAnonClient();

    expectPermissionDenied(
      await anon.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "x.png",
        p_mime_type: "image/png",
        p_file_size: 500,
        p_replaced_document_id: null,
      }),
    );
    expectPermissionDenied(
      await anon.rpc("confirm_document_upload", {
        p_applicant_id: applicantId,
        p_document_id: "00000000-0000-0000-0000-000000000000",
      }),
    );
    expectPermissionDenied(
      await anon.rpc("supersede_document", {
        p_applicant_id: applicantId,
        p_document_id: "00000000-0000-0000-0000-000000000000",
      }),
    );
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("document-upload-lifecycle RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
