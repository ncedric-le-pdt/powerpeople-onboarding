import { afterAll, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { tinyPngFixture } from "../../helpers/storage";
import { TestApplicantTracker } from "../../helpers/test-data";

// The whole upload path against real local Storage: prepare, PUT to the signed
// URL the way a browser (or an attacker holding that URL) would, confirm.

vi.mock("server-only", () => ({}));
let testClient: SupabaseClient;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => testClient }));

const service = await import("@/lib/applicants/document-service");

const BUCKET = "applicant-documents";
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("document upload content checks (real Storage)", () => {
  testClient = createTestServiceRoleClient();
  const pool = createTestDatabasePool();
  const tracker = new TestApplicantTracker();
  // The signed URL is rewritten onto the public origin; here both are the local stack.
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", process.env.TEST_SUPABASE_URL!);

  afterAll(async () => {
    await tracker.cleanup(testClient, pool);
    await pool.end();
    vi.unstubAllEnvs();
  });

  async function prepare(originalFilename: string, mimeType: string, bytes: Uint8Array) {
    const applicant = await createSyntheticApplicant(testClient);
    tracker.track(applicant.applicantId);
    const { data: seeded, error } = await testClient.rpc("seed_applicant_document_requirements", {
      p_applicant_id: applicant.applicantId,
    });
    expect(error).toBeNull();
    const authorization = await service.createDocumentUploadAuthorization(applicant.applicantId, {
      requirementId: seeded![0].requirement_id,
      originalFilename,
      mimeType,
      fileSize: bytes.byteLength,
    });
    if (!authorization.success) throw new Error(authorization.error);
    return { applicantId: applicant.applicantId, ...authorization };
  }

  function put(uploadUrl: string, bytes: Uint8Array, mimeType: string, upsert = false) {
    const form = new FormData();
    form.append("cacheControl", "3600");
    form.append("", new Blob([bytes as BlobPart], { type: mimeType }));
    return fetch(uploadUrl, { method: "PUT", headers: { "x-upsert": String(upsert) }, body: form });
  }

  async function row(documentId: string) {
    const { data, error } = await testClient
      .from("applicant_documents")
      .select("status, original_filename, storage_path")
      .eq("id", documentId)
      .single();
    expect(error).toBeNull();
    tracker.trackStoragePath(data!.storage_path);
    return data!;
  }

  test("a real picture is confirmed and its hostile name is stored sanitised", async () => {
    const { bytes, mimeType } = tinyPngFixture();
    const upload = await prepare("../../evil‮.exe", mimeType, bytes);
    expect((await put(upload.uploadUrl, bytes, mimeType)).ok).toBe(true);

    await expect(service.confirmStoredDocumentUpload(upload.applicantId, upload.documentId)).resolves.toEqual({ success: true });
    expect(await row(upload.documentId)).toMatchObject({ status: "uploaded", original_filename: "evil.exe.png" });
  });

  test.each([
    ["an executable declared as PDF", "application/pdf", Buffer.from("MZ\u0090\u0000program", "latin1")],
    ["a script declared as PNG", "image/png", Buffer.from("<svg onload=alert(1)>")],
    ["a truncated JPEG", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
  ])("%s is stored but never confirmed", async (_name, mimeType, bytes) => {
    const upload = await prepare("datei", mimeType, bytes);
    // Storage itself only compares the declared type, so the PUT succeeds.
    expect((await put(upload.uploadUrl, bytes, mimeType)).ok).toBe(true);

    const confirmed = await service.confirmStoredDocumentUpload(upload.applicantId, upload.documentId);

    expect(confirmed.success).toBe(false);
    expect((await row(upload.documentId)).status).toBe("pending_upload");
  });

  // The check would be worthless if the same signed URL could replace the
  // checked object afterwards.
  test.each([false, true])("a confirmed file cannot be overwritten with its upload URL (x-upsert: %s)", async (upsert) => {
    const { bytes, mimeType } = tinyPngFixture();
    const upload = await prepare("foto.png", mimeType, bytes);
    expect((await put(upload.uploadUrl, bytes, mimeType)).ok).toBe(true);
    await expect(service.confirmStoredDocumentUpload(upload.applicantId, upload.documentId)).resolves.toEqual({ success: true });

    const hostile = Buffer.alloc(bytes.byteLength, "M");
    const second = await put(upload.uploadUrl, hostile, mimeType, upsert);

    expect(second.ok).toBe(false);
    const { data } = await testClient.storage.from(BUCKET).download((await row(upload.documentId)).storage_path);
    expect(Buffer.from(await data!.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
  });
});
