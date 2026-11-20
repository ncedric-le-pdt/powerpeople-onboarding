import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { expectRpcSuccess } from "../../helpers/rpc";
import { createSubmittedApplicant, markExportedForLohn } from "../../helpers/receipt-fixtures";

// BEL-CX ledger below the application: real database and private storage, real completion renderer, no zvoove.
// Synthetic data only.

vi.mock("server-only", () => ({}));
let testClient: SupabaseClient;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => testClient }));

const service = await import("@/lib/belehrungen/completion/service");
const rpcWrappers = await import("@/lib/zvoove/outbound/completion-export-rpc");

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const ZVOOVE_OFFICE = 910606;

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungsnachweis export ledger (BEL-CX)", { timeout: 120_000 }, () => {
  let pool: Pool;
  let anon: SupabaseClient;
  const tracker = new TestApplicantTracker();
  const videoIds: string[] = [];

  beforeAll(async () => {
    testClient = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await pool.query(
      `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Mannheim') on conflict do nothing`,
      [ZVOOVE_OFFICE],
    );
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
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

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
    await pool.end();
  });

  /**
   * An exported Mannheim applicant with a final Belehrungen submission and a FINALIZED completion document.
   * By default the document row is seeded directly (fixture only, triggers off) so the ledger is tested without
   * private storage; `viaService` runs the real generator (render + storage) instead, which also queues the row.
   */
  async function finalizedDocument(options: { viaService?: boolean } = {}) {
    const a = await createSubmittedApplicant(testClient, tracker);
    const id = a.applicantId;
    await pool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, personalnummer_source, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate_id', 'candidate', '300000006', $3, 'Mannheim')`,
      [id, `cx-${randomUUID()}`, ZVOOVE_OFFICE],
    );
    await pool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       select $1, l.personalnummer, 'candidate', '300000006', null, 'success', 'full', now()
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
    const sets = await pool.query(`select training, id from public.belehrung_question_sets where status = 'released'`);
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
    if (options.viaService) {
      expect((await service.generateCompletionDocument(submissionId)).status).toBe("finalized");
    } else {
      const conn = await pool.connect();
      try {
        await conn.query(`set session_replication_role = replica`);
        await conn.query(
          `insert into public.belehrung_completion_documents
             (submission_id, applicant_id, status, attempt_count, generator_version, storage_path, pdf_sha256, byte_size,
              generated_at, identity_basis, rendered_personalnummer, rendered_personalnummer_source)
           values ($1, $2, 'finalized', 1, 'int-test', $3, $4, 1000, now(), 'recorded', 'cx-fixture', 'candidate_id')`,
          [submissionId, id, `test/${randomUUID()}.pdf`, randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "")],
        );
      } finally {
        await conn.query(`reset session_replication_role`);
        conn.release();
      }
      const seeded = (await pool.query(`select id from public.belehrung_completion_documents where submission_id = $1`, [submissionId])).rows[0].id as string;
      expect(await rpcWrappers.enqueueCompletionExport(seeded)).toEqual(expect.any(String));
    }
    const doc = (await pool.query(`select id, pdf_sha256, byte_size from public.belehrung_completion_documents where submission_id = $1`, [submissionId])).rows[0];
    return { applicantId: id, submissionId, documentId: doc.id as string, sha: doc.pdf_sha256 as string, size: doc.byte_size as number };
  }

  /** The ledger functions that return void answer null data: success is "no error". */
  const ok = (result: { error: { code?: string; message?: string } | null }) => {
    expect(result.error, result.error?.message).toBeNull();
  };
  const rowOf = async (documentId: string) =>
    (await pool.query(`select * from public.belehrung_completion_exports where document_id = $1`, [documentId])).rows[0];
  const rpc = async (fn: string, args: Record<string, unknown>) => testClient.rpc(fn, args);
  const claim = async (exportId: string, mode = "upload") => {
    const { data, error } = await rpc("internal_belehrung_cexp_claim", { p_export_id: exportId, p_mode: mode, p_max_attempts: 5 });
    expect(error).toBeNull();
    return ((data ?? []) as { claim_token: string }[])[0]?.claim_token ?? null;
  };
  const settle = (exportId: string, token: string, status: string, code = "x", block: string | null = null, minutes = 0) =>
    rpc("internal_belehrung_cexp_settle", { p_export_id: exportId, p_claim_token: token, p_status: status, p_error_code: code, p_block_reason: block, p_retry_minutes: minutes });

  describe("enqueue on finalization", () => {
    test("a finalized document is queued exactly once, with its recorded checksum and size", async () => {
      const d = await finalizedDocument({ viaService: true });
      const row = await rowOf(d.documentId);
      expect(row).toMatchObject({ status: "pending", attempts: 0, pdf_sha256: d.sha, byte_size: d.size, applicant_id: d.applicantId });
      // A duplicate trigger (second enqueue, regeneration attempt of a finalized document) never adds a row.
      expect(await rpcWrappers.enqueueCompletionExport(d.documentId)).toBe(row.id);
      expect((await service.generateCompletionDocument(d.submissionId)).status).toBe("already_finalized");
      expect((await pool.query(`select count(*)::int as n from public.belehrung_completion_exports where document_id = $1`, [d.documentId])).rows[0].n).toBe(1);
    });

    test("an unfinalized or unknown document is never queued", async () => {
      expect(await rpcWrappers.enqueueCompletionExport(randomUUID())).toBeNull();
    });

    test("the sweep queues finalized documents without a row, only from the given date on", async () => {
      const d = await finalizedDocument();
      await pool.query(`delete from public.belehrung_completion_exports where document_id = $1`, [d.documentId]);
      expect(await rpcWrappers.enqueueCompletionExportsSince(new Date(Date.now() + 3_600_000))).toBe(0);
      expect(await rowOf(d.documentId)).toBeUndefined();
      expect(await rpcWrappers.enqueueCompletionExportsSince(new Date(Date.now() - 3_600_000))).toBeGreaterThanOrEqual(1);
      expect((await rowOf(d.documentId)).status).toBe("pending");
    });
  });

  describe("claims and state machine", () => {
    test("two concurrent workers: exactly one wins the claim", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      const tokens = await Promise.all([claim(id), claim(id), claim(id)]);
      expect(tokens.filter(Boolean)).toHaveLength(1);
      const row = await rowOf(d.documentId);
      expect(row).toMatchObject({ status: "in_flight", attempts: 1 });
      expect(row.upload_started_at).toBeNull();
    });

    test("only the claim holder can mark the upload started (once), finalize or settle", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      const token = (await claim(id))!;
      const stranger = randomUUID();
      expect((await rpc("internal_belehrung_cexp_mark_upload_started", { p_export_id: id, p_claim_token: stranger })).error?.code).toBe("P0003");
      expect((await rpc("internal_belehrung_cexp_finalize", { p_export_id: id, p_claim_token: stranger, p_contact_id: 1, p_contact_db_id: 1, p_kontakt_id: 2 })).error?.code).toBe("P0003");
      expect((await settle(id, stranger, "failed")).error?.code).toBe("P0003");
      ok(await rpc("internal_belehrung_cexp_mark_upload_started", { p_export_id: id, p_claim_token: token }));
      expect((await rpc("internal_belehrung_cexp_mark_upload_started", { p_export_id: id, p_claim_token: token })).error?.code).toBe("P0003");
    });

    test("finalize records the file identity and ends all further claims, retries and settles", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      const token = (await claim(id))!;
      ok(await rpc("internal_belehrung_cexp_finalize", { p_export_id: id, p_claim_token: token, p_contact_id: 77, p_contact_db_id: 1, p_kontakt_id: 5 }));
      expect(await rowOf(d.documentId)).toMatchObject({ status: "exported", zvoove_contact_id: 77, zvoove_contact_db_id: 1, zvoove_kontakt_id: 5, claim_token: null });
      expect((await rowOf(d.documentId)).exported_at).not.toBeNull();
      expect(await claim(id)).toBeNull();
      expect(await claim(id, "reconcile")).toBeNull();
      expect((await rpc("internal_belehrung_cexp_finalize", { p_export_id: id, p_claim_token: token, p_contact_id: 78, p_contact_db_id: 1, p_kontakt_id: 5 })).error?.code).toBe("P0003");
    });

    test("failed rows wait for their backoff, are bounded, and a deferral gives the attempt back", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      let token = (await claim(id))!;
      ok(await settle(id, token, "failed", "zvoove_read_failed", null, 30));
      expect(await claim(id)).toBeNull(); // backoff not elapsed
      await pool.query(`update public.belehrung_completion_exports set next_attempt_at = now() where id = $1`, [id]);
      token = (await claim(id))!;
      expect(token).toBeTruthy();
      expect((await rowOf(d.documentId)).attempts).toBe(2);
      ok(await settle(id, token, "pending", "link_not_ready", null, 0));
      expect(await rowOf(d.documentId)).toMatchObject({ status: "pending", attempts: 1 });
      await pool.query(`update public.belehrung_completion_exports set status = 'failed', attempts = 5, next_attempt_at = now() where id = $1`, [id]);
      expect(await claim(id)).toBeNull(); // attempt bound reached: only an Office retry can reopen it
    });

    test("blocks need their reason, and the employee block only its own", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      const token = (await claim(id))!;
      expect((await settle(id, token, "blocked_identity", "x", null)).error?.code).toBe("P0004");
      expect((await settle(id, token, "failed", "x", "identity_mismatch")).error?.code).toBe("P0004");
      expect((await settle(id, token, "blocked_employee", "x", "identity_mismatch")).error?.code).toBe("P0004");
      ok(await settle(id, token, "blocked_employee", "employee_converted", "employee_converted"));
      expect(await rowOf(d.documentId)).toMatchObject({ status: "blocked_employee", block_reason: "employee_converted" });
      expect(await claim(id)).toBeNull(); // terminal: never retried automatically
    });

    test("a worker that died is released safely: never started -> pending, upload started -> reconciliation_required", async () => {
      const a = await finalizedDocument();
      const b = await finalizedDocument();
      const idA = (await rowOf(a.documentId)).id;
      const idB = (await rowOf(b.documentId)).id;
      await claim(idA);
      const tokenB = (await claim(idB))!;
      ok(await rpc("internal_belehrung_cexp_mark_upload_started", { p_export_id: idB, p_claim_token: tokenB }));
      expect(expectRpcSuccess(await rpc("internal_belehrung_cexp_sweep_stale", { p_stale_minutes: 10 }))).toBe(0); // fresh claims untouched
      await pool.query(`update public.belehrung_completion_exports set claimed_at = now() - interval '20 minutes' where id = any($1::uuid[])`, [[idA, idB]]);
      expect(expectRpcSuccess(await rpc("internal_belehrung_cexp_sweep_stale", { p_stale_minutes: 10 }))).toBe(2);
      expect((await rowOf(a.documentId)).status).toBe("pending");
      expect((await rowOf(b.documentId)).status).toBe("reconciliation_required");
      // The uncertain one is only ever re-READ (reconcile claim), never claimed for upload.
      expect(await claim(idB, "upload")).toBeNull();
      expect(await claim(idB, "reconcile")).toBeTruthy();
    });

    test("the due list returns upload work and reconcile work, never settled or exhausted rows", async () => {
      const a = await finalizedDocument();
      const b = await finalizedDocument();
      const idA = (await rowOf(a.documentId)).id;
      const idB = (await rowOf(b.documentId)).id;
      await pool.query(`update public.belehrung_completion_exports set status = 'reconciliation_required', attempts = 1 where id = $1`, [idB]);
      const due = await rpcWrappers.listDueCompletionExports({ limit: 50, maxAttempts: 5, maxReconcileAttempts: 6 });
      expect(due).toEqual(expect.arrayContaining([
        expect.objectContaining({ exportId: idA, mode: "upload" }),
        expect.objectContaining({ exportId: idB, mode: "reconcile" }),
      ]));
      await pool.query(`update public.belehrung_completion_exports set attempts = 6 where id = $1`, [idB]);
      await pool.query(`update public.belehrung_completion_exports set status = 'blocked_employee', block_reason = 'employee_converted' where id = $1`, [idA]);
      const after = (await rpcWrappers.listDueCompletionExports({ limit: 50, maxAttempts: 5, maxReconcileAttempts: 6 })) as { exportId: string }[];
      expect(after.map((r) => r.exportId)).not.toEqual(expect.arrayContaining([idA]));
      expect(after.map((r) => r.exportId)).not.toEqual(expect.arrayContaining([idB]));
    });
  });

  describe("Office read and retry (branch-checked)", () => {
    test("shows the status without Personalnummer, paths or raw errors; nothing for another branch", async () => {
      const d = await finalizedDocument();
      const own = expectRpcSuccess(await rpc("office_get_belehrung_completion_export", { p_applicant_id: d.applicantId, p_office_branch: "Mannheim" })) as Record<string, unknown>[];
      expect(own).toHaveLength(1);
      expect(Object.keys(own[0]).sort()).toEqual(["attempts", "block_reason", "can_retry", "exported_at", "last_attempt_at", "last_error_code", "status"]);
      expect(own[0]).toMatchObject({ status: "pending", can_retry: false });
      const other = await rpc("office_get_belehrung_completion_export", { p_applicant_id: d.applicantId, p_office_branch: "Hannover" });
      expect(other.error?.code).toBe("P0002");
      const view = await rpcWrappers.getOfficeCompletionExport(d.applicantId, "Mannheim");
      expect(view).toMatchObject({ status: "pending", canRetry: false });
      expect(await rpcWrappers.getOfficeCompletionExport(d.applicantId, "Hannover")).toBeNull();
    });

    test("retry re-queues only failed and identity-blocked rows, resets the attempts, and refuses everything else", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      const retry = async () => rpcWrappers.retryOfficeCompletionExportRow(d.applicantId, "Mannheim");
      const set = (status: string, block: string | null = null) =>
        pool.query(`update public.belehrung_completion_exports set status = $2, block_reason = $3, attempts = 5, next_attempt_at = now() + interval '1 day' where id = $1`, [id, status, block]);

      await set("failed");
      expect(await retry()).toBe("requeued");
      expect(await rowOf(d.documentId)).toMatchObject({ status: "pending", attempts: 0, block_reason: null });

      await set("blocked_identity", "identity_mismatch");
      expect((await rpcWrappers.getOfficeCompletionExport(d.applicantId, "Mannheim"))?.canRetry).toBe(true);
      expect(await retry()).toBe("requeued");

      for (const [status, block] of [["blocked_employee", "employee_converted"], ["reconciliation_required", null], ["exported", null], ["pending", null]] as const) {
        if (status === "exported") {
          await pool.query(`update public.belehrung_completion_exports set status = 'exported', block_reason = null, zvoove_contact_id = 1, zvoove_contact_db_id = 1, exported_at = now() where id = $1`, [id]);
        } else {
          await pool.query(
            `update public.belehrung_completion_exports set status = $2, block_reason = $3, attempts = 5, next_attempt_at = now() + interval '1 day',
               zvoove_contact_id = null, zvoove_contact_db_id = null, exported_at = null where id = $1`,
            [id, status, block],
          );
        }
        expect(await retry()).toBe("not_retryable");
        expect((await rowOf(d.documentId)).status).toBe(status);
      }
      // Another branch cannot retry it at all.
      expect(await rpcWrappers.retryOfficeCompletionExportRow(d.applicantId, "Hannover")).toBe("error");
    });
  });

  describe("privileges", () => {
    test("no role but service_role can reach the ledger, and service_role cannot write the table directly", async () => {
      const d = await finalizedDocument();
      const id = (await rowOf(d.documentId)).id;
      for (const [fn, args] of [
        ["internal_belehrung_cexp_enqueue", { p_document_id: d.documentId }],
        ["internal_belehrung_cexp_claim", { p_export_id: id, p_mode: "upload", p_max_attempts: 5 }],
        ["office_get_belehrung_completion_export", { p_applicant_id: d.applicantId, p_office_branch: "Mannheim" }],
        ["office_retry_belehrung_completion_export", { p_applicant_id: d.applicantId, p_office_branch: "Mannheim" }],
      ] as const) {
        expect((await anon.rpc(fn, args)).error, fn).not.toBeNull();
      }
      expect((await anon.from("belehrung_completion_exports").select("id")).data ?? []).toHaveLength(0);
      const write = await testClient.from("belehrung_completion_exports").update({ status: "exported" }).eq("id", id);
      expect(write.error).not.toBeNull();
      const read = await testClient.from("belehrung_completion_exports").select("id, status").eq("id", id);
      expect(read.error).toBeNull();
    });
  });
});
