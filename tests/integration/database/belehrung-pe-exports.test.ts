import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";
import { expectRpcError } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("belehrung_pe_exports ledger and policy (BEL-P9)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  /** Fixture rows only: triggers off so fake video/question-set references and the immutability guards do not interfere. */
  async function withReplica<T>(fn: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<T>): Promise<T> {
    const conn = await dbPool.connect();
    try {
      await conn.query(`set session_replication_role = replica`);
      return await fn((sql, params) => conn.query(sql, params));
    } finally {
      await conn.query(`reset session_replication_role`);
      conn.release();
    }
  }

  async function purge() {
    const ids = tracker.getTrackedApplicantIds();
    await withReplica(async (q) => {
      await q(`delete from public.belehrung_pe_policy_events`);
      if (ids.length === 0) return;
      await q(`delete from public.belehrung_pe_exports where applicant_id = any($1::uuid[])`, [ids]);
      await q(`delete from public.belehrung_completion_documents where applicant_id = any($1::uuid[])`, [ids]);
      await q(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [ids]);
      await q(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
    });
  }

  afterEach(async () => {
    await purge();
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await dbPool.end();
  });

  const SHA = "c".repeat(64);

  /** A finalized completion document whose submission and generation happened `ageMinutes` ago. */
  async function document(ageMinutes = 0, status: "finalized" | "pending" = "finalized") {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const cycleId = randomUUID();
    const submissionId = randomUUID();
    const documentId = randomUUID();
    const when = `now() - make_interval(mins => ${ageMinutes})`;
    await withReplica(async (q) => {
      await q(
        `insert into public.belehrung_cycles
           (id, applicant_id, cycle_number, origin, status, period_start, folgebelehrung_completed_at,
            sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
         values ($1, $2, 1, 'initial', 'submitted', '2026-11-18', now(), now(), ${when}, '2027-11-18')`,
        [cycleId, applicantId],
      );
      await q(
        `insert into public.belehrung_submissions
           (id, cycle_id, applicant_id, submitted_at, confirmation_text_version, confirmation_text,
            sicherheit_video_id, sicherheit_question_set_id, sicherheit_video_ended_at, sicherheit_passed_at, sicherheit_renewal_due_on,
            folgebelehrung_video_id, folgebelehrung_question_set_id, folgebelehrung_video_ended_at, folgebelehrung_passed_at, folgebelehrung_renewal_due_on)
         values ($1, $2, $3, ${when}, 'v', 't',
            $4, $5, '2026-11-18T10:00:00Z', '2026-11-18T10:05:00Z', '2027-11-18',
            $6, $7, '2026-11-19T10:00:00Z', '2026-11-19T10:05:00Z', '2027-11-19')`,
        [submissionId, cycleId, applicantId, randomUUID(), randomUUID(), randomUUID(), randomUUID()],
      );
      if (status === "finalized") {
        await q(
          `insert into public.belehrung_completion_documents
             (id, submission_id, applicant_id, status, generator_version, storage_path, pdf_sha256, byte_size, generated_at,
              identity_basis, rendered_personalnummer, rendered_personalnummer_source)
           values ($1, $2, $3, 'finalized', 'belehrung-completion-pdf/1', $4, $5, 1000, ${when}, 'recorded', '100006887', 'candidate_id')`,
          [documentId, submissionId, applicantId, `${documentId}.pdf`, SHA],
        );
      } else {
        await q(`insert into public.belehrung_completion_documents (id, submission_id, applicant_id) values ($1, $2, $3)`, [documentId, submissionId, applicantId]);
      }
    });
    return { applicantId, submissionId, documentId };
  }

  const isoSecond = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
  const cutoffStatement = (iso: string) => `Ich setze den Go-Live-Stichtag für den Belehrungsnachweis auf ${iso}`;
  async function setCutoff(date: Date, actor = "Tester") {
    const iso = isoSecond(date);
    return client.rpc("internal_belehrung_pe_set_cutoff", { p_cutoff: iso, p_actor: actor, p_statement: cutoffStatement(iso) });
  }
  const rowFor = async (documentId: string) =>
    (await dbPool.query(`select * from public.belehrung_pe_exports where document_id = $1`, [documentId])).rows[0];
  const allRows = async (documentId: string) =>
    (await dbPool.query(`select * from public.belehrung_pe_exports where document_id = $1`, [documentId])).rows;

  const FP = "d".repeat(64);
  const claim = (id: string, max = 5) =>
    client.rpc("internal_belehrung_pe_claim", {
      p_export_id: id, p_zvoove_employee_id: "100006887", p_category_id: "PERS", p_pdf_sha256: SHA, p_byte_size: 1000,
      p_request_fingerprint: FP, p_max_attempts: max,
    });

  async function pendingRow() {
    await setCutoff(new Date(Date.now() - 30 * 60_000));
    const doc = await document();
    await client.rpc("internal_belehrung_pe_enqueue");
    return { ...doc, id: (await rowFor(doc.documentId)).id as string };
  }

  describe("policy", () => {
    test("nothing is enqueued without a cutoff, however many finalized documents exist", async () => {
      const doc = await document();
      expect((await client.rpc("internal_belehrung_pe_enqueue")).data).toBe(0);
      expect(await allRows(doc.documentId)).toEqual([]);
      const policy = (await client.rpc("internal_belehrung_pe_policy")).data as { cutoff_at: string | null; category_id: string | null }[];
      expect(policy[0]).toMatchObject({ cutoff_at: null, category_id: null });
    });

    test("the cutoff needs the exact sentence, may not lie more than an hour in the past, and only moves forward", async () => {
      const at = new Date(Date.now() + 3600_000);
      expectRpcError(await client.rpc("internal_belehrung_pe_set_cutoff", { p_cutoff: isoSecond(at), p_actor: "T", p_statement: "ja" }), "P0011");
      expectRpcError(await setCutoff(new Date(Date.now() - 2 * 3600_000)), "P0012");
      expectRpcError(await client.rpc("internal_belehrung_pe_set_cutoff", { p_cutoff: isoSecond(at), p_actor: " ", p_statement: cutoffStatement(isoSecond(at)) }), "P0004");
      expect((await setCutoff(at)).error).toBeNull();
      expectRpcError(await setCutoff(new Date(at.getTime() - 60_000)), "P0012");
      const later = new Date(at.getTime() + 60_000);
      expect((await setCutoff(later, "Zweiter")).error).toBeNull();
      const policy = (await client.rpc("internal_belehrung_pe_policy")).data as { cutoff_at: string; cutoff_set_by: string }[];
      expect(new Date(policy[0].cutoff_at).getTime()).toBe(new Date(isoSecond(later)).getTime());
      expect(policy[0].cutoff_set_by).toBe("Zweiter");
    });

    test("the destination is a valid code with the exact sentence; the newest approval is effective", async () => {
      const stmt = (c: string) => `Ich genehmige die Ablage des Belehrungsnachweises in der zvoove-Dokumentenart ${c}`;
      expectRpcError(await client.rpc("internal_belehrung_pe_approve_destination", { p_category: "PERS", p_actor: "T", p_statement: "ok" }), "P0011");
      expectRpcError(await client.rpc("internal_belehrung_pe_approve_destination", { p_category: "bad code", p_actor: "T", p_statement: stmt("bad code") }), "P0004");
      expectRpcError(await client.rpc("internal_belehrung_pe_approve_destination", { p_category: "X".repeat(21), p_actor: "T", p_statement: stmt("X".repeat(21)) }), "P0004");
      expect((await client.rpc("internal_belehrung_pe_approve_destination", { p_category: "PERS", p_actor: "A", p_statement: stmt("PERS") })).error).toBeNull();
      expect((await client.rpc("internal_belehrung_pe_approve_destination", { p_category: "PA_2", p_actor: "B", p_statement: stmt("PA_2") })).error).toBeNull();
      const policy = (await client.rpc("internal_belehrung_pe_policy")).data as { category_id: string; destination_approved_by: string }[];
      expect(policy[0]).toMatchObject({ category_id: "PA_2", destination_approved_by: "B" });
    });

    test("policy events are immutable audit evidence", async () => {
      await setCutoff(new Date(Date.now() + 60_000));
      await expect(dbPool.query(`update public.belehrung_pe_policy_events set actor = 'x'`)).rejects.toMatchObject({ code: "P0006" });
      await expect(dbPool.query(`delete from public.belehrung_pe_policy_events`)).rejects.toMatchObject({ code: "P0006" });
      await expect(dbPool.query(`truncate public.belehrung_pe_policy_events`)).rejects.toMatchObject({ code: "P0006" });
    });
  });

  describe("enqueue: no backfill", () => {
    test("only documents finalized AND submitted at or after the cutoff are enqueued, once", async () => {
      const historic = await document(180);
      const justBefore = await document(45);
      await setCutoff(new Date(Date.now() - 30 * 60_000));
      const fresh = await document(0);
      const unfinished = await document(0, "pending");
      expect((await client.rpc("internal_belehrung_pe_enqueue")).data).toBe(1);
      expect((await client.rpc("internal_belehrung_pe_enqueue")).data).toBe(0);
      expect(await allRows(historic.documentId)).toEqual([]);
      expect(await allRows(justBefore.documentId)).toEqual([]);
      expect(await allRows(unfinished.documentId)).toEqual([]);
      expect(await rowFor(fresh.documentId)).toMatchObject({ status: "pending", attempts: 0, block_reason: null });
    });

    test("a document generated after the cutoff for an older submission is not enqueued (no late historic backfill)", async () => {
      await setCutoff(new Date(Date.now() - 30 * 60_000));
      const stuck = await document(120);
      await withReplica((q) => q(`update public.belehrung_completion_documents set generated_at = now() where id = $1`, [stuck.documentId]));
      expect((await client.rpc("internal_belehrung_pe_enqueue")).data).toBe(0);
    });

    test("one row per document is a database guarantee, and the ledger is not directly writable", async () => {
      const { documentId, applicantId, submissionId } = await pendingRow();
      await expect(
        dbPool.query(`insert into public.belehrung_pe_exports (document_id, submission_id, applicant_id) values ($1, $2, $3)`, [documentId, submissionId, applicantId]),
      ).rejects.toMatchObject({ code: "23505" });
      expect((await client.from("belehrung_pe_exports").insert({ document_id: documentId, submission_id: submissionId, applicant_id: applicantId })).error?.code).toBe("42501");
      expect((await client.from("belehrung_pe_exports").update({ status: "exported" }).eq("document_id", documentId)).error?.code).toBe("42501");
    });
  });

  describe("state machine", () => {
    test("claim is atomic under concurrency: exactly one of many claims wins; invalid input is rejected", async () => {
      const { id } = await pendingRow();
      const results = await Promise.all(Array.from({ length: 8 }, () => claim(id)));
      expect(results.filter((r) => (r.data as unknown[]).length === 1)).toHaveLength(1);
      expect((await claim(id)).data).toEqual([]);
      const row = await rowFor((await dbPool.query(`select document_id from public.belehrung_pe_exports where id = $1`, [id])).rows[0].document_id);
      expect(row).toMatchObject({ status: "in_flight", attempts: 1, category_id: "PERS", zvoove_employee_id: "100006887", pdf_sha256: SHA, byte_size: 1000, request_fingerprint: FP });
      for (const bad of [{ p_category_id: "no good" }, { p_zvoove_employee_id: "abc" }, { p_pdf_sha256: "xyz" }, { p_byte_size: 0 }, { p_request_fingerprint: "1" }]) {
        expectRpcError(
          await client.rpc("internal_belehrung_pe_claim", {
            p_export_id: id, p_zvoove_employee_id: "1", p_category_id: "PERS", p_pdf_sha256: SHA, p_byte_size: 1, p_request_fingerprint: FP, p_max_attempts: 5, ...bad,
          }),
          "P0004",
        );
      }
    });

    test("finalize needs the matching token and records the zvoove file identity once", async () => {
      const { id, documentId } = await pendingRow();
      const token = ((await claim(id)).data as { claim_token: string }[])[0].claim_token;
      expectRpcError(await client.rpc("internal_belehrung_pe_finalize", { p_export_id: id, p_claim_token: randomUUID(), p_contact_id: 7, p_contact_db_id: 8 }), "P0003");
      expectRpcError(await client.rpc("internal_belehrung_pe_finalize", { p_export_id: id, p_claim_token: null, p_contact_id: 7, p_contact_db_id: 8 }), "P0003");
      expectRpcError(await client.rpc("internal_belehrung_pe_finalize", { p_export_id: id, p_claim_token: token, p_contact_id: null, p_contact_db_id: 8 }), "P0004");
      expect((await client.rpc("internal_belehrung_pe_finalize", { p_export_id: id, p_claim_token: token, p_contact_id: 7, p_contact_db_id: 8 })).error).toBeNull();
      expect(await rowFor(documentId)).toMatchObject({ status: "exported", zvoove_contact_id: 7, zvoove_contact_db_id: 8, claim_token: null });
      expectRpcError(await client.rpc("internal_belehrung_pe_finalize", { p_export_id: id, p_claim_token: token, p_contact_id: 9, p_contact_db_id: 9 }), "P0003");
      expect((await claim(id)).data).toEqual([]); // exported is never claimed again
    });

    test("failed rows are retried only while attempts remain; reconciliation_required is never re-claimed", async () => {
      const a = await pendingRow();
      const tokenA = ((await claim(a.id)).data as { claim_token: string }[])[0].claim_token;
      expect((await client.rpc("internal_belehrung_pe_fail", { p_export_id: a.id, p_claim_token: tokenA, p_status: "failed", p_error_code: "preread_list_timeout" })).error).toBeNull();
      expect(await rowFor(a.documentId)).toMatchObject({ status: "failed", last_error_code: "preread_list_timeout", claim_token: null });
      expect((await claim(a.id, 1)).data).toEqual([]); // attempts exhausted
      expect(((await claim(a.id, 5)).data as unknown[]).length).toBe(1);
      expect((await rowFor(a.documentId)).attempts).toBe(2);

      const tokenA2 = (await rowFor(a.documentId)).claim_token;
      expectRpcError(await client.rpc("internal_belehrung_pe_fail", { p_export_id: a.id, p_claim_token: tokenA2, p_status: "bogus", p_error_code: "x" }), "P0004");
      expectRpcError(await client.rpc("internal_belehrung_pe_fail", { p_export_id: a.id, p_claim_token: tokenA2, p_status: "failed", p_error_code: "x", p_contact_id: 1, p_contact_db_id: 2 }), "P0004");
      expect((await client.rpc("internal_belehrung_pe_fail", { p_export_id: a.id, p_claim_token: tokenA2, p_status: "reconciliation_required", p_error_code: "file_readback_invalid_response", p_contact_id: 5, p_contact_db_id: 6 })).error).toBeNull();
      expect(await rowFor(a.documentId)).toMatchObject({ status: "reconciliation_required", zvoove_contact_id: 5, zvoove_contact_db_id: 6 });
      expect((await claim(a.id, 99)).data).toEqual([]);
    });

    test("a reconciliation_required row resolves only through the token-less finalize", async () => {
      const a = await pendingRow();
      const token = ((await claim(a.id)).data as { claim_token: string }[])[0].claim_token;
      await client.rpc("internal_belehrung_pe_fail", { p_export_id: a.id, p_claim_token: token, p_status: "reconciliation_required", p_error_code: "ambiguous_write" });
      expect((await client.rpc("internal_belehrung_pe_finalize", { p_export_id: a.id, p_claim_token: null, p_contact_id: 11, p_contact_db_id: 12 })).error).toBeNull();
      expect(await rowFor(a.documentId)).toMatchObject({ status: "exported", zvoove_contact_id: 11 });
    });

    test("a stale in-flight claim becomes reconciliation_required and is never claimable; a fresh one is untouched", async () => {
      const stale = await pendingRow();
      await claim(stale.id);
      await dbPool.query(`update public.belehrung_pe_exports set claimed_at = now() - interval '30 minutes' where id = $1`, [stale.id]);
      const fresh = await document();
      await client.rpc("internal_belehrung_pe_enqueue");
      const freshId = (await rowFor(fresh.documentId)).id as string;
      await claim(freshId);
      expect((await client.rpc("internal_belehrung_pe_sweep_stale", { p_stale_minutes: 10 })).data).toBe(1);
      expect(await rowFor(stale.documentId)).toMatchObject({ status: "reconciliation_required", last_error_code: "stale_claim", claim_token: null });
      expect((await rowFor(fresh.documentId)).status).toBe("in_flight");
      expect((await claim(stale.id, 99)).data).toEqual([]);
      expectRpcError(await client.rpc("internal_belehrung_pe_sweep_stale", { p_stale_minutes: 0 }), "P0004");
    });

    test("a block reason is recorded only on a pending row, uses a closed vocabulary, and is cleared by the claim", async () => {
      const a = await pendingRow();
      expect((await client.rpc("internal_belehrung_pe_note_block", { p_export_id: a.id, p_reason: "identity_not_matching" })).error).toBeNull();
      expect(await rowFor(a.documentId)).toMatchObject({ status: "pending", block_reason: "identity_not_matching" });
      expect((await rowFor(a.documentId)).blocked_at).not.toBeNull();
      expect((await client.rpc("internal_belehrung_pe_note_block", { p_export_id: a.id, p_reason: "free text" })).error).not.toBeNull();
      await claim(a.id);
      expect(await rowFor(a.documentId)).toMatchObject({ status: "in_flight", block_reason: null, blocked_at: null });
      expectRpcError(await client.rpc("internal_belehrung_pe_note_block", { p_export_id: a.id, p_reason: null }), "P0003");
    });
  });

  test("anon cannot read or call anything", async () => {
    const anon = createTestAnonClient();
    expect((await anon.from("belehrung_pe_exports").select("id")).error?.code).toBe("42501");
    expect((await anon.from("belehrung_pe_policy_events").select("id")).error?.code).toBe("42501");
    expect((await anon.rpc("internal_belehrung_pe_enqueue")).error?.code).toBe("42501");
    expect((await anon.rpc("internal_belehrung_pe_policy")).error?.code).toBe("42501");
    expect((await anon.rpc("internal_belehrung_pe_set_cutoff", { p_cutoff: new Date().toISOString(), p_actor: "x", p_statement: "x" })).error?.code).toBe("42501");
  });
});
