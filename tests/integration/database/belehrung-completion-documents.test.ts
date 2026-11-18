import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { createSubmittedApplicant, markExportedForLohn } from "../../helpers/receipt-fixtures";
import { extractPdfText } from "../../helpers/pdf-text";

// BEL-P3 below the browser: real database, real private storage, real renderer. Only storage
// faults are simulated. Synthetic data only.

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

const service = await import("@/lib/belehrungen/completion/service");
const { COMPLETION_BUCKET } = service;

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const ZVOOVE_OFFICE = 910303;

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrung completion document (BEL-P3)", { timeout: 120_000 }, () => {
  let pool: Pool;
  let anon: SupabaseClient;
  const tracker = new TestApplicantTracker();
  const lohnEmails = [generateSyntheticLohnEmail(), generateSyntheticLohnEmail()];
  let lohnMannheimId: string;
  let lohnHannoverId: string;
  const videoIds: string[] = [];

  beforeAll(async () => {
    testClient = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await pool.query(
      `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Mannheim') on conflict do nothing`,
      [ZVOOVE_OFFICE],
    );
    lohnMannheimId = (await ensureTestLohnUser(testClient, { email: lohnEmails[0], password: "Test-Password-1!" })).userId;
    lohnHannoverId = (await ensureTestLohnUser(testClient, { email: lohnEmails[1], password: "Test-Password-1!", branch: "Hannover" })).userId;
    for (const training of ["sicherheit", "folgebelehrung"]) {
      const path = `test/${randomUUID()}.mp4`;
      const version = expectRpcSuccess(
        await testClient.rpc("belehrung_register_video", {
          p_training: training,
          p_storage_path: path,
          p_sha256: createHash("sha256").update(path).digest("hex"),
          p_byte_size: 1234,
          p_duration_seconds: 540,
          p_subtitle_path: null,
        }),
      );
      const { rows } = await pool.query(`select id from public.belehrung_videos where training = $1 and version = $2`, [training, version]);
      videoIds.push(rows[0].id);
    }
  });

  beforeEach(() => {
    faults.upload = false;
    faults.corruptReadback = false;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  /** Fixtures only: immutability triggers are tested separately. */
  async function purge(applicantIds: string[]) {
    if (applicantIds.length === 0) return;
    const conn = await pool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      await conn.query(`delete from public.belehrung_completion_documents where applicant_id = any($1::uuid[])`, [applicantIds]);
      await conn.query(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [applicantIds]);
      await conn.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [applicantIds]);
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await purge(tracker.getTrackedApplicantIds());
    await tracker.cleanup(testClient, pool);
  });

  afterAll(async () => {
    const conn = await pool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      await conn.query(`delete from public.belehrung_videos where id = any($1::uuid[])`, [videoIds]);
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
    await pool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [ZVOOVE_OFFICE]);
    await deleteTestLohnUser(testClient, lohnEmails[0]);
    await deleteTestLohnUser(testClient, lohnEmails[1]);
    await pool.end();
  });

  /** An exported Mannheim employee with a final, immutable Belehrungen submission. */
  async function submittedEmployee() {
    const a = await createSubmittedApplicant(testClient, tracker);
    const id = a.applicantId;
    await pool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate', '300000003', $3, 'Mannheim')`,
      [id, `bel-${randomUUID()}`, ZVOOVE_OFFICE],
    );
    await pool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       select $1, l.personalnummer, 'candidate', '300000003', null, 'success', 'full', now()
       from public.zvoove_links l where l.applicant_id = $1`,
      [id],
    );
    await markExportedForLohn(pool, id);
    const cycle = (
      await pool.query(
        `insert into public.belehrung_cycles
           (applicant_id, cycle_number, origin, status, period_start, folgebelehrung_completed_at,
            sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
         values ($1, 1, 'initial', 'submitted', current_date, now(), now(), now(), current_date + 365) returning id`,
        [id],
      )
    ).rows[0].id as string;
    const sets = await pool.query(
      `select training, id from public.belehrung_question_sets where status = 'released'`,
    );
    const setOf = (training: string) => sets.rows.find((r) => r.training === training).id as string;
    const submissionId = (
      await pool.query(
        `insert into public.belehrung_submissions (
           cycle_id, applicant_id, confirmation_text_version, confirmation_text,
           sicherheit_video_id, sicherheit_question_set_id, sicherheit_video_ended_at, sicherheit_passed_at, sicherheit_renewal_due_on,
           folgebelehrung_video_id, folgebelehrung_question_set_id, folgebelehrung_video_ended_at, folgebelehrung_passed_at, folgebelehrung_renewal_due_on)
         values ($1, $2, 'int-test-v1', $3, $4, $5, now(), now(), current_date + 365, $6, $7, now(), now(), current_date + 180)
         returning id`,
        [cycle, id, "Testerklärung eins\nTestbestätigung zwei", videoIds[0], setOf("sicherheit"), videoIds[1], setOf("folgebelehrung")],
      )
    ).rows[0].id as string;
    return { applicantId: id, submissionId };
  }

  const docRow = async (submissionId: string) =>
    (await pool.query("select * from public.belehrung_completion_documents where submission_id = $1", [submissionId])).rows[0];
  const objectsOf = async (applicantId: string) =>
    (await pool.query("select name from storage.objects where bucket_id = $1 and name like $2", [COMPLETION_BUCKET, `${applicantId}/%`])).rows;

  test("generates a verified, private, finalized PDF with the submission content; Office and Lohn can read it", async () => {
    const e = await submittedEmployee();
    expect((await service.generateCompletionDocument(e.submissionId)).status).toBe("finalized");

    const row = await docRow(e.submissionId);
    expect(row.status).toBe("finalized");
    expect(row.generator_version).toBe("belehrung-completion-pdf/1");
    expect(row.attempt_count).toBe(1);
    expect(row.last_error_code).toBeNull();
    expect(row.generated_at).not.toBeNull();
    expect(await objectsOf(e.applicantId)).toHaveLength(1);

    const office = await service.getOfficeCompletionDownload(e.applicantId, "Mannheim");
    expect(office.status).toBe("ok");
    if (office.status !== "ok") return;
    expect(createHash("sha256").update(office.bytes).digest("hex")).toBe(row.pdf_sha256);
    const text = (await extractPdfText(office.bytes)).replace(/\s+/g, "");
    for (const expected of ["Belehrungsnachweis", "Sicherheitsbelehrung", "int-test-v1", "Testerklärungeins", "Testbestätigungzwei"]) {
      expect(text).toContain(expected);
    }

    const lohn = await service.getLohnCompletionDownload(lohnMannheimId, e.applicantId);
    expect(lohn.status).toBe("ok");
    expect(await service.getLohnCompletionDocument(lohnMannheimId, e.applicantId)).toMatchObject({ state: "finalized" });

    // Private bucket.
    const { rows } = await pool.query("select public from storage.buckets where id = $1", [COMPLETION_BUCKET]);
    expect(rows[0].public).toBe(false);
    const [{ name }] = await objectsOf(e.applicantId);
    expect((await anon.storage.from(COMPLETION_BUCKET).download(name)).error).not.toBeNull();
  });

  test("access is scoped: other branch (Office/Lohn) and unknown applicants see nothing", async () => {
    const e = await submittedEmployee();
    await service.generateCompletionDocument(e.submissionId);
    expect((await service.getOfficeCompletionDownload(e.applicantId, "Hannover")).status).toBe("not_found");
    expect((await service.getLohnCompletionDownload(lohnHannoverId, e.applicantId)).status).toBe("not_found");
    expect((await service.getOfficeCompletionDownload(randomUUID(), "Mannheim")).status).toBe("not_found");
  });

  test("a finalized document is never regenerated and is immutable; roles cannot touch the table", async () => {
    const e = await submittedEmployee();
    await service.generateCompletionDocument(e.submissionId);
    const before = await docRow(e.submissionId);
    expect((await service.generateCompletionDocument(e.submissionId)).status).toBe("already_finalized");
    expect((await service.generateCompletionDocument(e.submissionId, { manual: true })).status).toBe("already_finalized");
    expect((await docRow(e.submissionId)).pdf_sha256).toBe(before.pdf_sha256);
    expect(await objectsOf(e.applicantId)).toHaveLength(1);

    await expect(pool.query("update public.belehrung_completion_documents set attempt_count = 9 where id = $1", [before.id])).rejects.toMatchObject({ code: "P0003" });
    await expect(pool.query("delete from public.belehrung_completion_documents where id = $1", [before.id])).rejects.toMatchObject({ code: "P0003" });
    expect((await testClient.from("belehrung_completion_documents").update({ attempt_count: 9 }).eq("id", before.id)).error?.code).toBe("42501");
    expect((await testClient.from("belehrung_completion_documents").select("storage_path").limit(1)).error?.code).toBe("42501");
    expect((await anon.from("belehrung_completion_documents").select("id").limit(1)).error?.code).toBe("42501");
    expect((await anon.rpc("claim_belehrung_completion_document", { p_submission_id: e.submissionId })).error?.code).toBe("42501");
  });

  test("storage failure records a closed error code, then backoff defers, manual retry succeeds", async () => {
    const e = await submittedEmployee();
    faults.upload = true;
    expect(await service.generateCompletionDocument(e.submissionId)).toEqual({ status: "failed", errorCode: "storage_failed" });
    let row = await docRow(e.submissionId);
    expect(row).toMatchObject({ status: "failed", attempt_count: 1, last_error_code: "storage_failed", storage_path: null });

    faults.upload = false;
    expect(await service.generateCompletionDocument(e.submissionId)).toEqual({ status: "deferred", reason: "backoff" });
    expect(await service.getOfficeCompletionDocument(e.applicantId, "Mannheim")).toMatchObject({ state: "failed", errorCode: "storage_failed" });

    expect((await service.retryOfficeCompletionGeneration(e.applicantId, "Mannheim")).success).toBe(true);
    row = await docRow(e.submissionId);
    expect(row).toMatchObject({ status: "finalized", attempt_count: 2, last_error_code: null });
  });

  test("a corrupt read-back never finalizes and leaves no object", async () => {
    const e = await submittedEmployee();
    faults.corruptReadback = true;
    expect(await service.generateCompletionDocument(e.submissionId)).toEqual({ status: "failed", errorCode: "storage_failed" });
    expect((await docRow(e.submissionId)).status).toBe("failed");
    expect(await objectsOf(e.applicantId)).toHaveLength(0);
  });

  test("automatic attempts stop at 5; the manual retry ignores the bound; a live lease is never stolen", async () => {
    const e = await submittedEmployee();
    await service.generateCompletionDocument(e.submissionId); // creates the row...
    await pool.query("set session_replication_role = replica");
    await pool.query(
      `update public.belehrung_completion_documents set status = 'failed', last_error_code = 'unexpected', attempt_count = 5,
         last_attempt_at = now() - interval '2 hours', storage_path = null, pdf_sha256 = null, byte_size = null, generated_at = null,
         generator_version = null where submission_id = $1`,
      [e.submissionId],
    );
    await pool.query("reset session_replication_role");
    expect(await service.generateCompletionDocument(e.submissionId)).toEqual({ status: "deferred", reason: "exhausted" });
    const swept = await service.runCompletionRecovery();
    expect(swept.finalized).toBe(0);

    // A live lease blocks even a manual attempt.
    await pool.query("set session_replication_role = replica");
    await pool.query(
      `update public.belehrung_completion_documents set status = 'generating', claim_token = gen_random_uuid(),
         lease_expires_at = now() + interval '5 minutes', last_error_code = null where submission_id = $1`,
      [e.submissionId],
    );
    await pool.query("reset session_replication_role");
    expect(await service.generateCompletionDocument(e.submissionId, { manual: true })).toEqual({ status: "in_progress" });

    // Lease expired: interrupted attempt is eligible again for a manual retry.
    await pool.query("set session_replication_role = replica");
    await pool.query(`update public.belehrung_completion_documents set lease_expires_at = now() - interval '1 minute' where submission_id = $1`, [e.submissionId]);
    await pool.query("reset session_replication_role");
    expect((await service.retryOfficeCompletionGeneration(e.applicantId, "Mannheim")).success).toBe(true);
  });

  test("recovery sweep generates missing documents and concurrent claims create exactly one", async () => {
    const e = await submittedEmployee();
    expect(await docRow(e.submissionId)).toBeUndefined();
    const results = await Promise.all([
      service.generateCompletionDocument(e.submissionId),
      service.generateCompletionDocument(e.submissionId),
      service.generateCompletionDocument(e.submissionId),
    ]);
    expect(results.filter((r) => r.status === "finalized")).toHaveLength(1);
    expect(await objectsOf(e.applicantId)).toHaveLength(1);

    const e2 = await submittedEmployee();
    const summary = await service.runCompletionRecovery({ limit: 50 });
    expect(summary.finalized).toBeGreaterThanOrEqual(1);
    expect((await docRow(e2.submissionId)).status).toBe("finalized");
  });
});
