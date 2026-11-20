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
const exportInterface = await import("@/lib/belehrungen/completion/export-interface");
const { completionExportFilename } = await import("@/lib/belehrungen/completion/render");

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
      await conn.query(`delete from public.belehrung_completion_exports where applicant_id = any($1::uuid[])`, [applicantIds]);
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

  /**
   * An exported Mannheim employee with a final, immutable Belehrungen submission. The zvoove link is stored
   * verbatim (the test may pad the value); `withoutLink` removes it again after the export is recorded, which
   * is the "no Personalnummer mapping" situation.
   */
  async function submittedEmployee(
    options: { personalnummer?: string; source?: "external_payroll_employee_number" | "candidate_id"; withoutLink?: boolean } = {},
  ) {
    const a = await createSubmittedApplicant(testClient, tracker);
    const id = a.applicantId;
    await pool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, personalnummer_source, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, $3, 'candidate', '300000003', $4, 'Mannheim')`,
      [id, options.personalnummer ?? `bel-${randomUUID()}`, options.source ?? "external_payroll_employee_number", ZVOOVE_OFFICE],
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
    if (options.withoutLink) await pool.query(`delete from public.zvoove_links where applicant_id = $1`, [id]);
    return { applicantId: id, submissionId };
  }

  const setLink = (applicantId: string, patch: { personalnummer?: string; source?: string }) =>
    pool.query(
      `update public.zvoove_links set personalnummer = coalesce($2, personalnummer),
         personalnummer_source = coalesce($3, personalnummer_source) where applicant_id = $1`,
      [applicantId, patch.personalnummer ?? null, patch.source ?? null],
    );
  const linkOf = async (applicantId: string) =>
    (await pool.query(`select personalnummer, personalnummer_source from public.zvoove_links where applicant_id = $1`, [applicantId])).rows[0];
  const finalizedDoc = async (e: { submissionId: string }) => {
    expect((await service.generateCompletionDocument(e.submissionId)).status).toBe("finalized");
    return docRow(e.submissionId);
  };
  const rpcName = "check_belehrung_completion_identity";
  const check = async (documentId: string, personalnummer: string, source: string) =>
    expectRpcSuccess(await testClient.rpc(rpcName, { p_document_id: documentId, p_verified_personalnummer: personalnummer, p_verified_source: source }));
  const refOf = async (documentId: string) =>
    ((await testClient.rpc("get_belehrung_completion_export_ref", { p_document_id: documentId })).data as Record<string, unknown>[])[0];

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
         generator_version = null, identity_basis = 'open', rendered_personalnummer = null,
         rendered_personalnummer_source = null where submission_id = $1`,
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

  // ------------------------------------------------------------------ identity hardening

  test("the exact rendered identity is recorded with the document; bytes, hash, size, version and path are untouched", async () => {
    const e = await submittedEmployee({ personalnummer: `  ID-${randomUUID()}  `, source: "candidate_id" });
    const link = await linkOf(e.applicantId);
    const expected = String(link.personalnummer).trim();
    const row = await finalizedDoc(e);

    expect(row).toMatchObject({
      identity_basis: "recorded",
      rendered_personalnummer: expected,
      rendered_personalnummer_source: "candidate_id",
      generator_version: "belehrung-completion-pdf/1",
    });
    expect(row.storage_path).toMatch(new RegExp(`^${e.applicantId}/${row.id}-[0-9a-f-]{36}\\.pdf$`));

    // The recorded value is what is visible in the stored PDF, and the stored PDF is the recorded one.
    const dl = await service.getOfficeCompletionDownload(e.applicantId, "Mannheim");
    expect(dl.status).toBe("ok");
    if (dl.status !== "ok") return;
    expect(createHash("sha256").update(dl.bytes).digest("hex")).toBe(row.pdf_sha256);
    expect(dl.bytes.length).toBe(row.byte_size);
    expect((await extractPdfText(dl.bytes)).replace(/\s+/g, "")).toContain(`Personalnummer${expected}`.replace(/\s+/g, ""));

    // Immutable, including the new columns; the number is not readable through the table grant at all.
    for (const sql of [
      "update public.belehrung_completion_documents set rendered_personalnummer = 'x' where id = $1",
      "update public.belehrung_completion_documents set identity_basis = 'legacy_unrecorded', rendered_personalnummer = null, rendered_personalnummer_source = null where id = $1",
      "update public.belehrung_completion_documents set pdf_sha256 = repeat('a', 64) where id = $1",
    ]) {
      await expect(pool.query(sql, [row.id])).rejects.toMatchObject({ code: "P0003" });
    }
    expect((await testClient.from("belehrung_completion_documents").select("rendered_personalnummer").limit(1)).error?.code).toBe("42501");
    expect((await testClient.from("belehrung_completion_documents").select("identity_basis, rendered_personalnummer_source").limit(1)).error).toBeNull();
    expect(await docRow(e.submissionId)).toEqual(row);
  });

  test("a changed Personalnummer never alters the document; the identity check fails closed, a transition needs evidence", async () => {
    const e = await submittedEmployee({ source: "candidate_id" });
    const row = await finalizedDoc(e);
    const recorded = row.rendered_personalnummer as string;

    expect(await check(row.id, recorded, "candidate_id")).toBe("match");
    expect((await refOf(row.id)).identity_state).toBe("match");

    // Candidate id -> payroll number: possibly legitimate, but never an automatic permission.
    await setLink(e.applicantId, { personalnummer: `P-${randomUUID()}`, source: "external_payroll_employee_number" });
    const next = await linkOf(e.applicantId);
    expect((await refOf(row.id)).identity_state).toBe("transition_evidence_required");
    expect(await check(row.id, next.personalnummer, "external_payroll_employee_number")).toBe("transition_evidence_required");
    // The stale identity (still the recorded one) no longer matches the current link either.
    expect(await check(row.id, recorded, "candidate_id")).toBe("mismatch");
    // A verified identity that is not the applicant's current link is not accepted.
    expect(await check(row.id, `other-${randomUUID()}`, "external_payroll_employee_number")).toBe("mismatch");

    // A different number under the same convention is a plain mismatch.
    await setLink(e.applicantId, { personalnummer: `Q-${randomUUID()}`, source: "candidate_id" });
    expect((await refOf(row.id)).identity_state).toBe("mismatch");
    expect(await check(row.id, (await linkOf(e.applicantId)).personalnummer, "candidate_id")).toBe("mismatch");

    // Same digits but another convention are never treated as the same identity.
    await setLink(e.applicantId, { personalnummer: recorded, source: "external_payroll_employee_number" });
    expect(await check(row.id, recorded, "external_payroll_employee_number")).toBe("transition_evidence_required");
    expect(await check(row.id, recorded, "candidate_id")).toBe("mismatch");

    // The evidence did not move; restoring the link restores the match.
    expect(await docRow(e.submissionId)).toEqual(row);
    await setLink(e.applicantId, { personalnummer: recorded, source: "candidate_id" });
    expect(await check(row.id, recorded, "candidate_id")).toBe("match");
  });

  test("a mismatched employee target is rejected, whoever is verified", async () => {
    const a = await submittedEmployee();
    const b = await submittedEmployee();
    const docA = await finalizedDoc(a);
    const docB = await finalizedDoc(b);
    const linkA = await linkOf(a.applicantId);
    const linkB = await linkOf(b.applicantId);

    expect(await check(docA.id, linkA.personalnummer, linkA.personalnummer_source)).toBe("match");
    expect(await check(docA.id, linkB.personalnummer, linkB.personalnummer_source)).toBe("mismatch");
    expect(await check(docB.id, linkA.personalnummer, linkA.personalnummer_source)).toBe("mismatch");
    expect(await check(docA.id, "", "external_payroll_employee_number")).toBe("mismatch");
    expect(await check(docA.id, "   ", "external_payroll_employee_number")).toBe("mismatch");
    expect(await check(docA.id, linkA.personalnummer, "payroll")).toBe("mismatch");
    expect(await check(randomUUID(), linkA.personalnummer, linkA.personalnummer_source)).toBe("not_found");

    // Two applicants can never share a Personalnummer (unique), so A's number can never be linked to B.
    await expect(setLink(b.applicantId, { personalnummer: linkA.personalnummer })).rejects.toMatchObject({ code: "23505" });
  });

  test("without a zvoove mapping no document is created, the state is recoverable and nothing loops", async () => {
    const e = await submittedEmployee({ withoutLink: true });
    expect(await service.generateCompletionDocument(e.submissionId)).toEqual({ status: "failed", errorCode: "identity_unavailable" });
    let row = await docRow(e.submissionId);
    expect(row).toMatchObject({
      status: "failed",
      attempt_count: 1,
      last_error_code: "identity_unavailable",
      identity_basis: "open",
      rendered_personalnummer: null,
      storage_path: null,
    });
    expect(await objectsOf(e.applicantId)).toHaveLength(0);

    // Without a link the applicant is not in the Office / Lohn Belehrungen scope at all (that scope is built
    // from the link), so nothing is shown and nothing can be retried from there.
    expect(await service.getOfficeCompletionDocument(e.applicantId, "Mannheim")).toBeNull();

    // Even long after the backoff, the sweep leaves it alone while no link exists: no retry loop.
    const aged = async () => {
      await pool.query("set session_replication_role = replica");
      await pool.query(
        `update public.belehrung_completion_documents set last_attempt_at = now() - interval '3 hours' where submission_id = $1`,
        [e.submissionId],
      );
      await pool.query("reset session_replication_role");
    };
    await aged();
    for (let i = 0; i < 3; i++) {
      const due = expectRpcSuccess(await testClient.rpc("list_belehrung_completion_documents_needing_generation", { p_limit: 50 })) as { submission_id: string }[];
      expect(due.map((d) => d.submission_id)).not.toContain(e.submissionId);
      await service.runCompletionRecovery({ limit: 50 });
    }
    expect((await docRow(e.submissionId)).attempt_count).toBe(1);

    // A manual attempt ignores the bound but still cannot invent an identity.
    expect(await service.generateCompletionDocument(e.submissionId, { manual: true })).toEqual({ status: "failed", errorCode: "identity_unavailable" });
    row = await docRow(e.submissionId);
    expect(row).toMatchObject({ status: "failed", last_error_code: "identity_unavailable", attempt_count: 2 });
    expect(await objectsOf(e.applicantId)).toHaveLength(0);

    // The mapping appears: Office now sees the dedicated state (and its retry) ...
    await pool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate', '300000003', $3, 'Mannheim')`,
      [e.applicantId, `bel-${randomUUID()}`, ZVOOVE_OFFICE],
    );
    expect(await service.getOfficeCompletionDocument(e.applicantId, "Mannheim")).toMatchObject({ state: "failed", errorCode: "identity_unavailable" });
    // ... and the sweep picks it up (bounded, with the normal backoff) and finalizes with the identity.
    await aged();
    const due = expectRpcSuccess(await testClient.rpc("list_belehrung_completion_documents_needing_generation", { p_limit: 50 })) as { submission_id: string }[];
    expect(due.map((d) => d.submission_id)).toContain(e.submissionId);
    expect((await service.runCompletionRecovery({ limit: 50 })).finalized).toBeGreaterThanOrEqual(1);
    expect(await docRow(e.submissionId)).toMatchObject({ status: "finalized", identity_basis: "recorded", last_error_code: null });
  });

  test("a mapping that disappears after finalization blocks the export check; the evidence stays intact and verifiable", async () => {
    const e = await submittedEmployee();
    const row = await finalizedDoc(e);
    const link = await linkOf(e.applicantId);
    await pool.query(`delete from public.zvoove_links where applicant_id = $1`, [e.applicantId]);
    expect((await refOf(row.id)).identity_state).toBe("no_link");
    expect(await check(row.id, link.personalnummer, link.personalnummer_source)).toBe("no_link");
    // Office / Lohn scope follows the link (unchanged behaviour); the stored evidence itself is untouched.
    expect((await exportInterface.loadVerifiedCompletionBytes(row.id)).status).toBe("ok");
    expect(await docRow(e.submissionId)).toEqual(row);
  });

  test("documents finalized before the amendment keep working for Office and Lohn but are not exportable", async () => {
    const e = await submittedEmployee();
    const row = await finalizedDoc(e);
    // Simulate a row that was finalized before identity recording existed (triggers off, fixtures only).
    await pool.query("set session_replication_role = replica");
    await pool.query(
      `update public.belehrung_completion_documents set identity_basis = 'legacy_unrecorded', rendered_personalnummer = null,
         rendered_personalnummer_source = null where id = $1`,
      [row.id],
    );
    await pool.query("reset session_replication_role");
    const legacy = await docRow(e.submissionId);
    const link = await linkOf(e.applicantId);

    expect(await check(row.id, link.personalnummer, link.personalnummer_source)).toBe("not_recorded");
    expect(await refOf(row.id)).toMatchObject({ identity_basis: "legacy_unrecorded", identity_state: "not_recorded" });
    expect((await service.getOfficeCompletionDownload(e.applicantId, "Mannheim")).status).toBe("ok");
    expect((await service.getLohnCompletionDownload(lohnMannheimId, e.applicantId)).status).toBe("ok");
    expect((await service.generateCompletionDocument(e.submissionId)).status).toBe("already_finalized");
    expect((await service.generateCompletionDocument(e.submissionId, { manual: true })).status).toBe("already_finalized");
    expect(await docRow(e.submissionId)).toEqual(legacy);
    // A legacy row stays immutable like every finalized row.
    await expect(
      pool.query(`update public.belehrung_completion_documents set identity_basis = 'recorded' where id = $1`, [row.id]),
    ).rejects.toMatchObject({ code: "P0003" });
  });

  test("no path can finalize a document without its identity", async () => {
    const e = await submittedEmployee();
    const claim = expectRpcSuccess(await testClient.rpc("claim_belehrung_completion_document", { p_submission_id: e.submissionId })) as {
      outcome: string;
      document_id: string;
      claim_token: string;
    }[];
    const { document_id: documentId, claim_token: claimToken } = claim[0];
    const path = `${e.applicantId}/${documentId}-${claimToken}.pdf`;
    const common = { p_document_id: documentId, p_claim_token: claimToken, p_storage_path: path, p_pdf_sha256: "a".repeat(64), p_byte_size: 10, p_generator_version: "x/1" };

    // The six-argument function is still callable but fails closed with a clear, closed code.
    expect((await testClient.rpc("finalize_belehrung_completion_document", common)).error?.code).toBe("P0005");
    // v2 refuses a missing, untrimmed, empty or unknown identity.
    for (const bad of [
      { p_rendered_personalnummer: "", p_rendered_personalnummer_source: "candidate_id" },
      { p_rendered_personalnummer: " x ", p_rendered_personalnummer_source: "candidate_id" },
      { p_rendered_personalnummer: "x", p_rendered_personalnummer_source: "guess" },
      { p_rendered_personalnummer: null, p_rendered_personalnummer_source: "candidate_id" },
      { p_rendered_personalnummer: "x", p_rendered_personalnummer_source: null },
    ]) {
      expect((await testClient.rpc("finalize_belehrung_completion_document_v2", { ...common, ...bad })).error?.code).toBe("P0004");
    }
    // Neither does a direct write: the guard refuses to finalize without a recorded identity, and refuses to
    // create a finalized or identity-carrying row at all.
    await expect(
      pool.query(
        `update public.belehrung_completion_documents set status = 'finalized', identity_basis = 'legacy_unrecorded' where id = $1`,
        [documentId],
      ),
    ).rejects.toMatchObject({ code: "P0005" });
    await expect(
      pool.query(
        `insert into public.belehrung_completion_documents (submission_id, applicant_id, status, identity_basis)
         values ($1, $2, 'finalized', 'legacy_unrecorded')`,
        [randomUUID(), e.applicantId],
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(P0005|23503)$/) });
    expect(await docRow(e.submissionId)).toMatchObject({ status: "generating", identity_basis: "open" });
    expect(
      (await testClient.rpc("fail_belehrung_completion_document", { p_document_id: documentId, p_claim_token: claimToken, p_error_code: "unexpected" })).data,
    ).toBe(true);
  });

  test("the export interface is service-role only and exposes neither names, Personalnummer values nor storage paths", async () => {
    const e = await submittedEmployee();
    const row = await finalizedDoc(e);
    const link = await linkOf(e.applicantId);

    for (const [name, args] of [
      ["get_belehrung_completion_export_ref", { p_document_id: row.id }],
      [rpcName, { p_document_id: row.id, p_verified_personalnummer: link.personalnummer, p_verified_source: link.personalnummer_source }],
      ["get_belehrung_completion_storage_ref", { p_document_id: row.id }],
      ["get_belehrung_completion_source", { p_submission_id: e.submissionId }],
      [
        "finalize_belehrung_completion_document_v2",
        {
          p_document_id: row.id, p_claim_token: randomUUID(), p_storage_path: "x.pdf", p_pdf_sha256: "a".repeat(64), p_byte_size: 1,
          p_generator_version: "x/1", p_rendered_personalnummer: "x", p_rendered_personalnummer_source: "candidate_id",
        },
      ],
    ] as const) {
      expect((await anon.rpc(name, args as never)).error?.code, name).toBe("42501");
    }

    const ref = await refOf(row.id);
    expect(Object.keys(ref).sort()).toEqual(
      [
        "applicant_id", "byte_size", "document_id", "generated_at", "generator_version", "identity_basis", "identity_state",
        "pdf_sha256", "rendered_personalnummer_source", "status", "submission_id", "submitted_at",
      ].sort(),
    );
    expect(JSON.stringify(ref)).not.toContain(link.personalnummer);
    expect(JSON.stringify(ref)).not.toContain(row.storage_path);

    const typed = await exportInterface.getCompletionExportRef(row.id);
    expect(typed).toMatchObject({
      documentId: row.id,
      status: "finalized",
      identityBasis: "recorded",
      identityState: "match",
      personalnummerSource: link.personalnummer_source,
    });
    if (typed && typed !== "error") {
      expect(typed.exportFilename).toBe(completionExportFilename(typed.submittedAt, row.pdf_sha256));
    }
    expect(typed && typed !== "error" ? typed.exportFilename : null).toMatch(/^Belehrungsnachweis_\d{4}-\d{2}-\d{2}_[0-9a-f]{8}\.pdf$/);
    expect(typed && typed !== "error" ? typed.exportFilename : "").toContain((row.pdf_sha256 as string).slice(0, 8));
    expect(JSON.stringify(typed)).not.toContain(link.personalnummer);
    expect(JSON.stringify(typed)).not.toContain(row.storage_path);

    expect(await exportInterface.checkCompletionIdentity(row.id, { personalnummer: link.personalnummer, source: link.personalnummer_source })).toBe("match");
    expect(await exportInterface.checkCompletionIdentity(row.id, { personalnummer: "nope", source: "candidate_id" })).toBe("mismatch");
    expect(await exportInterface.getCompletionExportRef("not-a-uuid")).toBeNull();
    expect(await exportInterface.getCompletionExportRef(randomUUID())).toBeNull();

    // Bytes only after size and SHA-256 match what was recorded.
    const ok = await exportInterface.loadVerifiedCompletionBytes(row.id);
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") expect(createHash("sha256").update(ok.bytes).digest("hex")).toBe(row.pdf_sha256);
    faults.corruptReadback = true;
    expect((await exportInterface.loadVerifiedCompletionBytes(row.id)).status).toBe("unavailable");
    faults.corruptReadback = false;

    // A document that is not finalized has no storage reference and no filename.
    const e2 = await submittedEmployee();
    faults.upload = true;
    await service.generateCompletionDocument(e2.submissionId);
    faults.upload = false;
    const failedDoc = await docRow(e2.submissionId);
    expect(await exportInterface.loadVerifiedCompletionBytes(failedDoc.id)).toEqual({ status: "not_ready" });
    expect(await exportInterface.getCompletionExportRef(failedDoc.id)).toMatchObject({ status: "failed", identityState: "not_finalized", exportFilename: null });
    expect(await check(failedDoc.id, link.personalnummer, link.personalnummer_source)).toBe("not_finalized");
  });

  test("transition_evidence_required is fail-closed: nothing is retried, regenerated or removed", async () => {
    const e = await submittedEmployee({ source: "candidate_id" });
    const row = await finalizedDoc(e);
    const objectsBefore = await objectsOf(e.applicantId);
    expect(objectsBefore).toHaveLength(1);

    // The Personalnummer changes from the candidate id to a payroll number.
    await setLink(e.applicantId, { personalnummer: `P-${randomUUID()}`, source: "external_payroll_employee_number" });
    const next = await linkOf(e.applicantId);
    expect(await check(row.id, next.personalnummer, next.personalnummer_source)).toBe("transition_evidence_required");
    expect((await refOf(row.id)).identity_state).toBe("transition_evidence_required");

    // No path treats it as a reason to act: not selected by the sweep, not regenerated automatically or manually,
    // not touched by the Office retry, and the evidence (row and object) is exactly as before.
    const due = expectRpcSuccess(await testClient.rpc("list_belehrung_completion_documents_needing_generation", { p_limit: 50 })) as { submission_id: string }[];
    expect(due.map((d) => d.submission_id)).not.toContain(e.submissionId);
    await service.runCompletionRecovery({ limit: 50 });
    expect((await service.generateCompletionDocument(e.submissionId)).status).toBe("already_finalized");
    expect((await service.generateCompletionDocument(e.submissionId, { manual: true })).status).toBe("already_finalized");
    expect(await service.retryOfficeCompletionGeneration(e.applicantId, "Mannheim")).toEqual({ success: true, state: "finalized" });
    expect(await docRow(e.submissionId)).toEqual(row);
    expect(await objectsOf(e.applicantId)).toEqual(objectsBefore);
    const dl = await service.getOfficeCompletionDownload(e.applicantId, "Mannheim");
    expect(dl.status).toBe("ok");
    if (dl.status === "ok") expect(createHash("sha256").update(dl.bytes).digest("hex")).toBe(row.pdf_sha256);

    // The evidence cannot be deleted through the database either.
    await expect(pool.query("delete from public.belehrung_completion_documents where id = $1", [row.id])).rejects.toMatchObject({ code: "P0003" });
  });

  test("catalog: no role but service_role can execute the completion functions, and no role can write the table", async () => {
    const fns = await pool.query(
      `select p.oid::regprocedure::text as sig,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
              coalesce((select bool_or(a.grantee = 0) from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a), false) as public_grant
         from pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.proname like '%belehrung_completion%'`,
    );
    const names = fns.rows.map((r) => r.sig as string);
    for (const expected of [
      "finalize_belehrung_completion_document(uuid,uuid,text,text,integer,text)",
      "finalize_belehrung_completion_document_v2(uuid,uuid,text,text,integer,text,text,text)",
      "get_belehrung_completion_export_ref(uuid)",
      "check_belehrung_completion_identity(uuid,text,text)",
      "get_belehrung_completion_storage_ref(uuid)",
    ]) {
      expect(names).toContain(expected);
    }
    // Exactly the two finalize overloads exist: the legacy signature (fails closed) and v2.
    expect(names.filter((n) => n.startsWith("finalize_belehrung_completion_document"))).toHaveLength(2);
    for (const row of fns.rows) {
      expect({ sig: row.sig, anon: row.anon, authenticated: row.authenticated, public_grant: row.public_grant }).toEqual({
        sig: row.sig, anon: false, authenticated: false, public_grant: false,
      });
    }
    const writes = await pool.query(
      `select grantee, privilege_type from information_schema.table_privileges
        where table_schema = 'public' and table_name = 'belehrung_completion_documents'
          and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC') and privilege_type <> 'SELECT'`,
    );
    expect(writes.rows).toEqual([]);
  });
});
