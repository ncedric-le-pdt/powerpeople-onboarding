import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
} from "../../helpers/database";
import { assertSafeTestEnvironment } from "../../helpers/environment";
import { ensureReceiptRolloutActive } from "../../helpers/receipt-rollout";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { createSubmittedApplicant, markExportedForLohn } from "../../helpers/receipt-fixtures";
import { extractPdfText } from "../../helpers/pdf-text";
import { RECEIPT_GENERATOR_VERSION } from "@/lib/receipt/render";

// The Einreichungsnachweis end to end below the browser: real database, real private storage,
// real renderer. Only the failure injection (storage faults, a render that throws) is simulated.
// Synthetic data only.

vi.mock("server-only", () => ({}));

const faults = { upload: false, corruptReadback: false };
let testClient: SupabaseClient;

function wrapped(): SupabaseClient {
  return new Proxy(testClient, {
    get(target, prop) {
      if (prop === "storage") {
        return {
          from: (bucket: string) => {
            const real = target.storage.from(bucket) as unknown as Record<string, (...args: unknown[]) => unknown>;
            return new Proxy(real, {
              get(inner, method: string) {
                if (method === "upload" && faults.upload) {
                  return async () => ({ data: null, error: { name: "StorageApiError", message: "injected" } });
                }
                if (method === "download" && faults.corruptReadback) {
                  return async () => ({ data: new Blob([new Uint8Array([1, 2, 3])]), error: null });
                }
                return inner[method].bind(inner);
              },
            });
          },
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => wrapped() }));

const renderControl = vi.hoisted(() => ({ failNext: false, beforeRender: null as null | (() => Promise<void>) }));
vi.mock("@/lib/receipt/render", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/receipt/render")>();
  return {
    ...actual,
    renderSubmissionReceipt: async (...args: Parameters<typeof actual.renderSubmissionReceipt>) => {
      if (renderControl.beforeRender) {
        const hook = renderControl.beforeRender;
        renderControl.beforeRender = null;
        await hook();
      }
      if (renderControl.failNext) {
        renderControl.failNext = false;
        throw new Error("injected render failure");
      }
      return actual.renderSubmissionReceipt(...args);
    },
  };
});

const { generateSubmissionReceipt, loadVerifiedReceiptBytes, runReceiptRecovery, RECEIPT_BUCKET } = await import(
  "@/lib/receipt/receipt-service"
);
const officeService = await import("@/lib/office/submission-receipt-service");
const lohnService = await import("@/lib/lohn/submission-receipt-service");
const { toStoredRef } = await import("@/lib/receipt/receipt-view");

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe.skipIf(!hasIsolatedTestEnvironment)("submission receipt service (EIN-02)", { timeout: 120_000 }, () => {
  let pool: Pool;
  let anon: SupabaseClient;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmails = [generateSyntheticLohnEmail(), generateSyntheticLohnEmail()];
  let lohnMannheimId: string;
  let lohnHannoverId: string;
  const consoleErrors: unknown[][] = [];

  beforeAll(async () => {
    testClient = createTestServiceRoleClient();
    await ensureReceiptRolloutActive(testClient);
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await ensureTestOfficeUser(testClient, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" });
    lohnMannheimId = (await ensureTestLohnUser(testClient, { email: lohnEmails[0], password: "Test-Password-1!" })).userId;
    lohnHannoverId = (await ensureTestLohnUser(testClient, { email: lohnEmails[1], password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  beforeEach(() => {
    faults.upload = false;
    faults.corruptReadback = false;
    renderControl.failNext = false;
    renderControl.beforeRender = null;
    consoleErrors.length = 0;
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      consoleErrors.push(args);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await tracker.cleanup(testClient, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(testClient, officeEmail);
    await deleteTestLohnUser(testClient, lohnEmails[0]);
    await deleteTestLohnUser(testClient, lohnEmails[1]);
    await pool.end();
  });

  const objectsOf = async (applicantId: string) =>
    (await pool.query("select name from storage.objects where bucket_id = $1 and name like $2", [RECEIPT_BUCKET, `${applicantId}/%`])).rows.map(
      (row: { name: string }) => row.name,
    );

  const profileOf = async (applicantId: string) =>
    (await pool.query("select * from public.applicant_profiles where applicant_id = $1", [applicantId])).rows[0];

  const receiptRow = async (applicantId: string) =>
    (await pool.query("select * from public.submission_receipts where applicant_id = $1", [applicantId])).rows[0];

  const storedRefOf = async (applicantId: string) => {
    const row = await officeService.readOfficeReceiptRow(applicantId, "Mannheim");
    return row ? toStoredRef(applicantId, row.row) : null;
  };

  // ------------------------------------------------------------------------------------------
  describe("generation", () => {
    test("renders the submitted evidence into a private, verified, finalized receipt", async () => {
      const a = await createSubmittedApplicant(testClient, tracker, {
        bank: { taxId: "86095742719", socialSecurityNumber: "65170839J003" },
      });
      const result = await generateSubmissionReceipt(a.applicantId);
      expect(result.status).toBe("finalized");

      const row = await receiptRow(a.applicantId);
      expect(row.status).toBe("finalized");
      expect(row.generator_version).toBe(RECEIPT_GENERATOR_VERSION);
      const paths = await objectsOf(a.applicantId);
      expect(paths).toHaveLength(1);
      expect(row.storage_path).toBe(paths[0]);

      const ref = await storedRefOf(a.applicantId);
      expect(ref).not.toBeNull();
      const verified = await loadVerifiedReceiptBytes(ref!);
      expect(verified.ok).toBe(true);
      if (!verified.ok) return;
      expect(verified.bytes.subarray(0, 5).toString()).toBe("%PDF-");
      expect(sha256(verified.bytes)).toBe(row.pdf_sha256);
      expect(verified.bytes.length).toBe(row.byte_size);

      // Full, unmasked submitted values.
      const profile = await profileOf(a.applicantId);
      const text = (await extractPdfText(verified.bytes)).replace(/\s+/g, "");
      for (const value of [profile.first_name, profile.last_name, profile.iban, profile.tax_id, profile.social_security_number, profile.account_holder]) {
        expect(value).toBeTruthy();
        expect(text).toContain(String(value).replace(/\s+/g, ""));
      }
      expect(text).toContain("Einreichungsnachweis");
      expect(text).toContain("Ausdrücklichbestätigt");
    });

    test("the bucket is private: no public URL and no anonymous download", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      const [path] = await objectsOf(a.applicantId);

      const { rows } = await pool.query("select public, allowed_mime_types from storage.buckets where id = $1", [RECEIPT_BUCKET]);
      expect(rows[0].public).toBe(false);
      expect(rows[0].allowed_mime_types).toEqual(["application/pdf"]);

      const { supabaseUrl } = assertSafeTestEnvironment();
      const publicResponse = await fetch(`${supabaseUrl}/storage/v1/object/public/${RECEIPT_BUCKET}/${path}`);
      expect(publicResponse.ok).toBe(false);
      const anonDownload = await anon.storage.from(RECEIPT_BUCKET).download(path);
      expect(anonDownload.error).not.toBeNull();
      expect(anonDownload.data).toBeNull();
    });

    test("renders the SUBMITTED snapshot, never the current mutable profile", async () => {
      const a = await createSubmittedApplicant(testClient, tracker, { personal: { firstName: "Vorher", lastName: "Eingereicht" } });
      await pool.query("update public.applicant_profiles set first_name = 'Nachher', last_name = 'Geaendert' where applicant_id = $1", [a.applicantId]);
      await generateSubmissionReceipt(a.applicantId);
      const ref = (await storedRefOf(a.applicantId))!;
      const verified = await loadVerifiedReceiptBytes(ref);
      if (!verified.ok) throw new Error("expected bytes");
      const text = (await extractPdfText(verified.bytes)).replace(/\s+/g, "");
      expect(text).toContain("Vorher");
      expect(text).toContain("Eingereicht");
      expect(text).not.toContain("Nachher");
      expect(text).not.toContain("Geaendert");
    });

    test("a finalized receipt is never regenerated: repeated and manual calls change nothing", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      expect((await generateSubmissionReceipt(a.applicantId)).status).toBe("finalized");
      const before = await receiptRow(a.applicantId);
      for (const manual of [false, true, false]) {
        expect((await generateSubmissionReceipt(a.applicantId, { manual })).status).toBe("already_finalized");
      }
      const after = await receiptRow(a.applicantId);
      expect(after.pdf_sha256).toBe(before.pdf_sha256);
      expect(after.storage_path).toBe(before.storage_path);
      expect(after.attempt_count).toBe(before.attempt_count);
      expect(await objectsOf(a.applicantId)).toEqual([before.storage_path]);
    });

    test("concurrent generation: exactly one receipt, one stored object, one winner", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      const results = await Promise.all(Array.from({ length: 6 }, () => generateSubmissionReceipt(a.applicantId)));
      expect(results.filter((r) => r.status === "finalized")).toHaveLength(1);
      expect(results.every((r) => ["finalized", "in_progress", "already_finalized"].includes(r.status))).toBe(true);
      expect((await pool.query("select count(*)::int n from public.submission_receipts where applicant_id = $1", [a.applicantId])).rows[0].n).toBe(1);
      expect(await objectsOf(a.applicantId)).toHaveLength(1);
      expect((await receiptRow(a.applicantId)).status).toBe("finalized");
    });

    test("deterministic: the same snapshot always renders the same bytes", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      const { renderSubmissionReceipt } = await import("@/lib/receipt/render");
      const { parseStoredSnapshot } = await import("@/lib/receipt/snapshot");
      const { rows } = await pool.query("select id, form_version, evidence_level, snapshot_canonical, snapshot_sha256, submitted_at from public.applicant_submissions where applicant_id = $1", [a.applicantId]);
      const evidence = { submissionId: rows[0].id, submittedAt: rows[0].submitted_at.toISOString(), formVersion: rows[0].form_version, evidenceLevel: rows[0].evidence_level, snapshotCanonical: rows[0].snapshot_canonical, snapshotSha256: rows[0].snapshot_sha256 };
      const meta = { submissionId: evidence.submissionId, snapshotSha256: evidence.snapshotSha256 };
      const one = await renderSubmissionReceipt(parseStoredSnapshot(evidence), meta);
      const two = await renderSubmissionReceipt(parseStoredSnapshot(evidence), meta);
      expect(sha256(one)).toBe(sha256(two));
    });

    test("an applicant without a snapshot gets no receipt, nothing is reconstructed from the profile", async () => {
      const created = await createSyntheticApplicant(testClient);
      tracker.track(created.applicantId);
      await saveValidPersonalData(testClient, created.applicantId);
      expect((await generateSubmissionReceipt(created.applicantId)).status).toBe("no_submission");
      expect(await receiptRow(created.applicantId)).toBeUndefined();
      expect(await objectsOf(created.applicantId)).toHaveLength(0);
    });

    test("legacy_unconfirmed evidence yields a receipt that says so", async () => {
      const a = await createSubmittedApplicant(testClient, tracker, { evidence: "legacy" });
      expect((await generateSubmissionReceipt(a.applicantId)).status).toBe("finalized");
      const verified = await loadVerifiedReceiptBytes((await storedRefOf(a.applicantId))!);
      if (!verified.ok) throw new Error("expected bytes");
      const text = (await extractPdfText(verified.bytes)).replace(/\s+/g, "");
      expect(text).toContain("Altbestand(nichtbestätigt)");
      expect(text).not.toContain("Bestätigt(FormularfassungundSitzungnachgewiesen)");
    });

    test("an uploaded document appears as evidence, and no receipt ever becomes an applicant document", async () => {
      const a = await createSubmittedApplicant(testClient, tracker, { documents: ["infection_protection_instruction"] });
      const counts = async () => ({
        documents: (await pool.query("select count(*)::int n from public.applicant_documents where applicant_id = $1", [a.applicantId])).rows[0].n,
        requirements: (await pool.query("select count(*)::int n from public.applicant_document_requirements where applicant_id = $1", [a.applicantId])).rows[0].n,
      });
      const before = await counts();
      expect((await generateSubmissionReceipt(a.applicantId)).status).toBe("finalized");
      expect(await counts()).toEqual(before);
      const verified = await loadVerifiedReceiptBytes((await storedRefOf(a.applicantId))!);
      if (!verified.ok) throw new Error("expected bytes");
      const text = (await extractPdfText(verified.bytes)).replace(/\s+/g, "");
      expect(text).toContain("Infektionsschutzbelehrung");
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("failure and recovery", () => {
    test("a render failure never touches the submission and leaves a recoverable failed receipt", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      renderControl.failNext = true;
      const result = await generateSubmissionReceipt(a.applicantId);
      expect(result).toEqual({ status: "failed", failureCode: "render_failed" });

      const { rows } = await pool.query("select status, submitted_at from public.applicants where id = $1", [a.applicantId]);
      expect(rows[0].status).toBe("submitted");
      expect(rows[0].submitted_at).not.toBeNull();
      expect((await pool.query("select count(*)::int n from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rows[0].n).toBe(1);
      const row = await receiptRow(a.applicantId);
      expect(row.status).toBe("failed");
      expect(row.failure_code).toBe("render_failed");
      expect(await objectsOf(a.applicantId)).toHaveLength(0);

      // Backoff holds the automatic path off; a manual retry succeeds and creates no second receipt.
      expect((await generateSubmissionReceipt(a.applicantId)).status).toBe("deferred");
      expect((await generateSubmissionReceipt(a.applicantId, { manual: true })).status).toBe("finalized");
      expect((await pool.query("select count(*)::int n from public.submission_receipts where applicant_id = $1", [a.applicantId])).rows[0].n).toBe(1);
    });

    test("a storage failure is recorded and leaves no object behind", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      faults.upload = true;
      expect(await generateSubmissionReceipt(a.applicantId)).toEqual({ status: "failed", failureCode: "storage_failed" });
      faults.upload = false;
      expect((await receiptRow(a.applicantId)).failure_code).toBe("storage_failed");
      expect(await objectsOf(a.applicantId)).toHaveLength(0);
    });

    test("bytes that do not read back identically are never finalized and the object is removed", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      faults.corruptReadback = true;
      expect(await generateSubmissionReceipt(a.applicantId)).toEqual({ status: "failed", failureCode: "storage_failed" });
      faults.corruptReadback = false;
      expect((await receiptRow(a.applicantId)).status).toBe("failed");
      expect(await objectsOf(a.applicantId)).toHaveLength(0);
    });

    test("an interrupted attempt is picked up by the recovery sweep and finalized", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      // A generator that claimed and then died.
      await testClient.rpc("claim_submission_receipt_generation", { p_applicant_id: a.applicantId, p_manual: false });
      await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where applicant_id = $1", [a.applicantId]);

      const summary = await runReceiptRecovery({ applicantIds: [a.applicantId] });
      expect(summary.finalized).toBeGreaterThanOrEqual(1);
      expect((await receiptRow(a.applicantId)).status).toBe("finalized");
      expect(await objectsOf(a.applicantId)).toHaveLength(1);
    });

    test("the sweep generates missing receipts, leaves finalized ones alone and ignores applicants without snapshot", async () => {
      const missing = await createSubmittedApplicant(testClient, tracker);
      const done = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(done.applicantId);
      const doneBefore = await receiptRow(done.applicantId);
      const none = await createSyntheticApplicant(testClient);
      tracker.track(none.applicantId);

      await runReceiptRecovery({ limit: 50, applicantIds: [missing.applicantId, done.applicantId, none.applicantId] });
      expect((await receiptRow(missing.applicantId)).status).toBe("finalized");
      expect((await receiptRow(done.applicantId)).pdf_sha256).toBe(doneBefore.pdf_sha256);
      expect(await receiptRow(none.applicantId)).toBeUndefined();
    });

    test("a generator that loses its claim mid-run leaves no object and does not overwrite the new holder", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      renderControl.beforeRender = async () => {
        await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where applicant_id = $1", [a.applicantId]);
        await testClient.rpc("claim_submission_receipt_generation", { p_applicant_id: a.applicantId, p_manual: true });
      };
      expect((await generateSubmissionReceipt(a.applicantId)).status).toBe("in_progress");
      expect(await objectsOf(a.applicantId)).toHaveLength(0);
      expect((await receiptRow(a.applicantId)).status).toBe("generating");

      await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where applicant_id = $1", [a.applicantId]);
      expect((await generateSubmissionReceipt(a.applicantId, { manual: true })).status).toBe("finalized");
      expect(await objectsOf(a.applicantId)).toHaveLength(1);
    });

    test("logs and error codes never contain applicant data", async () => {
      const a = await createSubmittedApplicant(testClient, tracker, {
        personal: { firstName: "Geheimvorname", lastName: "Geheimnachname" },
        bank: { taxId: "86095742719" },
      });
      renderControl.failNext = true;
      await generateSubmissionReceipt(a.applicantId);
      faults.upload = true;
      await generateSubmissionReceipt(a.applicantId, { manual: true });
      faults.upload = false;
      const logged = JSON.stringify(consoleErrors);
      for (const secret of ["Geheimvorname", "Geheimnachname", "DE89370400440532013000", "86095742719", a.email]) {
        expect(logged).not.toContain(secret);
      }
      const { rows } = await pool.query("select failure_code from public.submission_receipts where applicant_id = $1", [a.applicantId]);
      expect(["render_failed", "storage_failed"]).toContain(rows[0].failure_code);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("integrity before download", () => {
    test("stored bytes that no longer match the recorded SHA-256 are never served", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      const [path] = await objectsOf(a.applicantId);
      const ref = (await storedRefOf(a.applicantId))!;
      expect((await loadVerifiedReceiptBytes(ref)).ok).toBe(true);

      const tampered = new Uint8Array(await (await testClient.storage.from(RECEIPT_BUCKET).download(path)).data!.arrayBuffer());
      tampered[tampered.length - 20] ^= 0xff;
      const { error } = await testClient.storage.from(RECEIPT_BUCKET).upload(path, tampered, { upsert: true, contentType: "application/pdf" });
      expect(error).toBeNull();

      expect(await loadVerifiedReceiptBytes(ref)).toEqual({ ok: false, reason: "integrity_failed" });
      expect(await officeService.getOfficeReceiptDownload(a.applicantId, "Mannheim")).toEqual({ status: "unavailable" });
    });

    test("a missing object is reported as unavailable, not as success", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      const [path] = await objectsOf(a.applicantId);
      await testClient.storage.from(RECEIPT_BUCKET).remove([path]);
      expect(await officeService.getOfficeReceiptDownload(a.applicantId, "Mannheim")).toEqual({ status: "unavailable" });
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("Office", () => {
    test("pending, then available with open/download bytes and a controlled file name", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      const pending = await officeService.getOfficeSubmissionReceipt(a.applicantId, "Mannheim");
      expect(pending?.state).toBe("pending");
      expect(await officeService.getOfficeReceiptDownload(a.applicantId, "Mannheim")).toEqual({ status: "not_ready" });

      await generateSubmissionReceipt(a.applicantId);
      const view = await officeService.getOfficeSubmissionReceipt(a.applicantId, "Mannheim");
      expect(view).toMatchObject({ state: "finalized", evidenceLevel: "confirmed", generatorVersion: RECEIPT_GENERATOR_VERSION, exportState: "not_exported" });
      expect(JSON.stringify(view)).not.toMatch(/storage|sha256|\.pdf/i);

      const download = await officeService.getOfficeReceiptDownload(a.applicantId, "Mannheim");
      expect(download.status).toBe("ok");
      if (download.status !== "ok") return;
      expect(download.filename).toMatch(/^Einreichungsnachweis_\d{4}-\d{2}-\d{2}\.pdf$/);
      expect(download.bytes.subarray(0, 5).toString()).toBe("%PDF-");
    });

    test("another branch and unknown applicants get nothing", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      expect(await officeService.getOfficeSubmissionReceipt(a.applicantId, "Hannover")).toBeNull();
      expect(await officeService.getOfficeReceiptDownload(a.applicantId, "Hannover")).toEqual({ status: "not_found" });
      expect(await officeService.getOfficeReceiptDownload("00000000-0000-4000-8000-000000000000", "Mannheim")).toEqual({ status: "not_found" });
      expect(await officeService.getOfficeReceiptDownload("not-a-uuid", "Mannheim")).toEqual({ status: "not_found" });
    });

    test("retry: generates a pending receipt, is a no-op once finalized, refuses a live attempt and another branch", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      expect(await officeService.retryOfficeReceiptGeneration(a.applicantId, "Hannover")).toMatchObject({ success: false });
      expect(await receiptRow(a.applicantId)).toBeUndefined(); // the wrong branch started nothing

      expect(await officeService.retryOfficeReceiptGeneration(a.applicantId, "Mannheim")).toEqual({ success: true, state: "finalized" });
      const before = await receiptRow(a.applicantId);
      expect(await officeService.retryOfficeReceiptGeneration(a.applicantId, "Mannheim")).toEqual({ success: true, state: "finalized" });
      expect((await receiptRow(a.applicantId)).pdf_sha256).toBe(before.pdf_sha256);
      expect(await objectsOf(a.applicantId)).toHaveLength(1);

      const b = await createSubmittedApplicant(testClient, tracker);
      await testClient.rpc("claim_submission_receipt_generation", { p_applicant_id: b.applicantId, p_manual: false });
      expect(await officeService.retryOfficeReceiptGeneration(b.applicantId, "Mannheim")).toMatchObject({ success: false });
    });

    test("retry recovers a failed and an interrupted receipt", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      renderControl.failNext = true;
      await generateSubmissionReceipt(a.applicantId);
      expect((await officeService.getOfficeSubmissionReceipt(a.applicantId, "Mannheim"))?.state).toBe("failed");
      expect(await officeService.retryOfficeReceiptGeneration(a.applicantId, "Mannheim")).toEqual({ success: true, state: "finalized" });

      const b = await createSubmittedApplicant(testClient, tracker);
      await testClient.rpc("claim_submission_receipt_generation", { p_applicant_id: b.applicantId, p_manual: false });
      await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where applicant_id = $1", [b.applicantId]);
      expect((await officeService.getOfficeSubmissionReceipt(b.applicantId, "Mannheim"))?.leaseExpired).toBe(true);
      expect(await officeService.retryOfficeReceiptGeneration(b.applicantId, "Mannheim")).toEqual({ success: true, state: "finalized" });
    });

    test("an applicant without snapshot has no retryable receipt", async () => {
      const created = await createSyntheticApplicant(testClient);
      tracker.track(created.applicantId);
      await saveValidPersonalData(testClient, created.applicantId);
      expect((await officeService.getOfficeSubmissionReceipt(created.applicantId, "Mannheim"))?.state).toBe("not_available");
      expect(await officeService.retryOfficeReceiptGeneration(created.applicantId, "Mannheim")).toMatchObject({ success: false });
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("Lohn", () => {
    test("an applicant that is not exported yet is invisible; once exported Lohn gets the same PDF as Office", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);

      expect(await lohnService.getLohnSubmissionReceipt(lohnMannheimId, a.applicantId)).toBeNull();
      expect(await lohnService.getLohnReceiptDownload(lohnMannheimId, a.applicantId)).toEqual({ status: "not_found" });

      await markExportedForLohn(pool, a.applicantId);
      const view = await lohnService.getLohnSubmissionReceipt(lohnMannheimId, a.applicantId);
      expect(view).toMatchObject({ state: "finalized" });
      expect(JSON.stringify(view)).not.toMatch(/storage|sha256|\.pdf/i);

      const lohn = await lohnService.getLohnReceiptDownload(lohnMannheimId, a.applicantId);
      const office = await officeService.getOfficeReceiptDownload(a.applicantId, "Mannheim");
      expect(lohn.status).toBe("ok");
      expect(office.status).toBe("ok");
      if (lohn.status !== "ok" || office.status !== "ok") return;
      expect(sha256(lohn.bytes)).toBe(sha256(office.bytes));
      expect(lohn.filename).toBe(office.filename);
      expect((await receiptRow(a.applicantId)).pdf_sha256).toBe(sha256(lohn.bytes));
      // One stored object, one receipt row: Lohn did not get a copy.
      expect(await objectsOf(a.applicantId)).toHaveLength(1);
    });

    test("Lohn of another branch and users that are not Lohn users get nothing", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await generateSubmissionReceipt(a.applicantId);
      await markExportedForLohn(pool, a.applicantId);
      expect(await lohnService.getLohnReceiptDownload(lohnHannoverId, a.applicantId)).toEqual({ status: "not_found" });
      expect(await lohnService.getLohnSubmissionReceipt(lohnHannoverId, a.applicantId)).toBeNull();
      const office = await officeService.readOfficeReceiptRow(a.applicantId, "Mannheim");
      expect(office).not.toBeNull();
      const { data } = await testClient.auth.admin.listUsers();
      const officeUser = data.users.find((user) => user.email === officeEmail)!;
      expect(await lohnService.getLohnReceiptDownload(officeUser.id, a.applicantId)).toEqual({ status: "not_found" });
      expect(await lohnService.getLohnReceiptDownload("not-a-uuid", a.applicantId)).toEqual({ status: "not_found" });
    });

    test("Lohn sees a pending receipt as not ready, never a path", async () => {
      const a = await createSubmittedApplicant(testClient, tracker);
      await markExportedForLohn(pool, a.applicantId);
      expect((await lohnService.getLohnSubmissionReceipt(lohnMannheimId, a.applicantId))?.state).toBe("pending");
      expect(await lohnService.getLohnReceiptDownload(lohnMannheimId, a.applicantId)).toEqual({ status: "not_ready" });
    });
  });
});
