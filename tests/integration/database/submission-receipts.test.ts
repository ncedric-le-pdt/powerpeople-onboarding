import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
} from "../../helpers/database";
import { ensureReceiptRolloutActive } from "../../helpers/receipt-rollout";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail, createExportedApplicantForTest } from "../../helpers/lohn-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  acquireDocumentsOnlyClaim,
  createSubmittedApplicant,
  deleteReceiptExportEvidence,
  markExportedForLohn,
} from "../../helpers/receipt-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

test.runIf(process.env.CI === "true" && !hasIsolatedTestEnvironment)(
  "EIN-02 database tests must not be skipped in CI: TEST_ENVIRONMENT is not 'true'",
  () => {
    throw new Error("CI did not provide the isolated test database (TEST_ENVIRONMENT !== 'true')");
  },
);

type ClaimRow = { outcome: string; receipt_id: string | null; claim_token: string | null; submission_id: string | null };

const PDF_SHA = "a".repeat(64);

/** For RPCs that return void: success means no error. */
const expectOk = (result: { error: { message: string } | null }) => {
  if (result.error) throw new Error(`expected success, got error: ${result.error.message}`);
};

describe.skipIf(!hasIsolatedTestEnvironment)("submission_receipts (EIN-02)", { timeout: 60_000 }, () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmails = { mannheim: generateSyntheticLohnEmail(), hannover: generateSyntheticLohnEmail() };
  let officeUserId: string;
  let lohnMannheimId: string;
  let lohnHannoverId: string;
  let plainUserId: string;
  const plainEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    await ensureReceiptRolloutActive(client);
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohnMannheimId = (await ensureTestLohnUser(client, { email: lohnEmails.mannheim, password: "Test-Password-1!" })).userId;
    lohnHannoverId = (await ensureTestLohnUser(client, { email: lohnEmails.hannover, password: "Test-Password-1!", branch: "Hannover" })).userId;
    // A user that is neither Office nor Lohn.
    const { data } = await client.auth.admin.createUser({ email: plainEmail, password: "Test-Password-1!", email_confirm: true });
    plainUserId = data.user!.id;
  });

  afterEach(async () => {
    await deleteReceiptExportEvidence(pool, tracker.getTrackedApplicantIds());
    await pool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [tracker.getTrackedApplicantIds()],
    );
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, plainEmail);
    await deleteTestLohnUser(client, lohnEmails.mannheim);
    await deleteTestLohnUser(client, lohnEmails.hannover);
    await pool.end();
  });

  const claim = async (applicantId: string, manual = false): Promise<ClaimRow> =>
    (expectRpcSuccess(
      await client.rpc("claim_submission_receipt_generation", { p_applicant_id: applicantId, p_manual: manual }),
    ) as ClaimRow[])[0];

  const finalize = (receiptId: string, token: string, applicantId: string, overrides: Record<string, unknown> = {}) =>
    client.rpc("finalize_submission_receipt", {
      p_receipt_id: receiptId,
      p_claim_token: token,
      p_storage_path: `${applicantId}/${receiptId}-${token}.pdf`,
      p_pdf_sha256: PDF_SHA,
      p_byte_size: 1234,
      p_generator_version: "receipt-pdf/1",
      ...overrides,
    });

  async function finalizedReceipt(applicantId: string) {
    const c = await claim(applicantId);
    expectOk(await finalize(c.receipt_id!, c.claim_token!, applicantId));
    return c.receipt_id!;
  }

  const receiptRows = async (applicantId: string) =>
    (await pool.query("select * from public.submission_receipts where applicant_id = $1", [applicantId])).rows;

  // ------------------------------------------------------------------------------------------
  describe("claim / finalize / fail", () => {
    test("an applicant without a snapshot has no receipt and none is created", async () => {
      const created = await createSyntheticApplicant(client);
      tracker.track(created.applicantId);
      const result = await claim(created.applicantId);
      expect(result.outcome).toBe("no_submission");
      expect(await receiptRows(created.applicantId)).toHaveLength(0);
    });

    test("the first claim creates exactly one pending-then-generating receipt linked to the snapshot", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const result = await claim(a.applicantId);
      expect(result.outcome).toBe("claimed");
      const rows = await receiptRows(a.applicantId);
      expect(rows).toHaveLength(1);
      const { rows: subs } = await pool.query(
        "select id, snapshot_sha256 from public.applicant_submissions where applicant_id = $1",
        [a.applicantId],
      );
      expect(rows[0].submission_id).toBe(subs[0].id);
      expect(rows[0].snapshot_sha256).toBe(subs[0].snapshot_sha256);
      expect(rows[0].status).toBe("generating");
      expect(rows[0].attempt_count).toBe(1);
    });

    test("concurrent claims: exactly one generator proceeds, one receipt exists", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const results = await Promise.all(Array.from({ length: 8 }, () => claim(a.applicantId)));
      expect(results.filter((r) => r.outcome === "claimed")).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "in_progress")).toHaveLength(7);
      expect(await receiptRows(a.applicantId)).toHaveLength(1);
    });

    test("finalize needs the current claim token and settles exactly once", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const c = await claim(a.applicantId);
      expectRpcError(await finalize(c.receipt_id!, randomUUID(), a.applicantId), "P0002");
      expectOk(await finalize(c.receipt_id!, c.claim_token!, a.applicantId, { p_byte_size: 10 }));
      expectRpcError(await finalize(c.receipt_id!, c.claim_token!, a.applicantId), "P0002");
      const [row] = await receiptRows(a.applicantId);
      expect(row.status).toBe("finalized");
      expect(row.pdf_sha256).toBe(PDF_SHA);
      expect(row.claim_token).toBeNull();
      expect(row.finalized_at).not.toBeNull();
    });

    test("a finalized receipt is never claimed again, manual or not", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const receiptId = await finalizedReceipt(a.applicantId);
      for (const manual of [false, true]) {
        const again = await claim(a.applicantId, manual);
        expect(again.outcome).toBe("already_finalized");
        expect(again.receipt_id).toBe(receiptId);
        expect(again.claim_token).toBeNull();
      }
      expect(await receiptRows(a.applicantId)).toHaveLength(1);
    });

    test("a storage path of another applicant is refused", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const c = await claim(a.applicantId);
      expectRpcError(await finalize(c.receipt_id!, c.claim_token!, randomUUID()), "P0004");
    });

    test("failure is recorded with a closed code; automatic retry waits out the backoff, manual does not", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const c = await claim(a.applicantId);
      const failed = await client.rpc("fail_submission_receipt_generation", {
        p_receipt_id: c.receipt_id, p_claim_token: c.claim_token, p_failure_code: "render_failed",
      });
      expect(failed.data).toBe(true);
      const [row] = await receiptRows(a.applicantId);
      expect(row.status).toBe("failed");
      expect(row.failure_code).toBe("render_failed");
      expect((await claim(a.applicantId)).outcome).toBe("backoff");
      expect((await claim(a.applicantId, true)).outcome).toBe("claimed");
    });

    test("an unknown failure code is refused by the table", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const c = await claim(a.applicantId);
      const result = await client.rpc("fail_submission_receipt_generation", {
        p_receipt_id: c.receipt_id, p_claim_token: c.claim_token, p_failure_code: "Max Mustermann has IBAN DE00",
      });
      expect(result.error?.code).toBe("23514");
    });

    test("automatic attempts are bounded; a manual attempt is not", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const c = await claim(a.applicantId);
      await client.rpc("fail_submission_receipt_generation", {
        p_receipt_id: c.receipt_id, p_claim_token: c.claim_token, p_failure_code: "storage_failed",
      });
      await pool.query(
        "update public.submission_receipts set attempt_count = 5, last_attempt_at = now() - interval '2 days' where applicant_id = $1",
        [a.applicantId],
      );
      expect((await claim(a.applicantId)).outcome).toBe("exhausted");
      expect((await claim(a.applicantId, true)).outcome).toBe("claimed");
    });

    test("an interrupted attempt (expired lease) is reclaimed and the old holder can no longer finalize", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const first = await claim(a.applicantId);
      expect((await claim(a.applicantId, true)).outcome).toBe("in_progress");
      await pool.query(
        "update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where applicant_id = $1",
        [a.applicantId],
      );
      const second = await claim(a.applicantId, true);
      expect(second.outcome).toBe("claimed");
      expect(second.claim_token).not.toBe(first.claim_token);
      expectRpcError(await finalize(first.receipt_id!, first.claim_token!, a.applicantId), "P0002");
      expectOk(await finalize(second.receipt_id!, second.claim_token!, a.applicantId));
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("immutability and constraints", () => {
    test("a finalized receipt cannot be updated or deleted, not even by a superuser", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await finalizedReceipt(a.applicantId);
      await expect(pool.query("update public.submission_receipts set pdf_sha256 = $2 where applicant_id = $1", [a.applicantId, "b".repeat(64)])).rejects.toMatchObject({ code: "P0003" });
      await expect(pool.query("update public.submission_receipts set status = 'failed', failure_code = 'unexpected' where applicant_id = $1", [a.applicantId])).rejects.toMatchObject({ code: "P0003" });
      await expect(pool.query("delete from public.submission_receipts where applicant_id = $1", [a.applicantId])).rejects.toMatchObject({ code: "P0003" });
      expect((await receiptRows(a.applicantId))[0].pdf_sha256).toBe(PDF_SHA);
    });

    test("the link to the snapshot cannot be rewritten before finalization either", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await claim(a.applicantId);
      await expect(
        pool.query("update public.submission_receipts set snapshot_sha256 = $2 where applicant_id = $1", [a.applicantId, "c".repeat(64)]),
      ).rejects.toMatchObject({ code: "P0003" });
    });

    test("one receipt per submission is a database guarantee", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await claim(a.applicantId);
      const { rows } = await pool.query("select id, snapshot_sha256 from public.applicant_submissions where applicant_id = $1", [a.applicantId]);
      await expect(
        pool.query("insert into public.submission_receipts (applicant_id, submission_id, snapshot_sha256) values ($1, $2, $3)", [a.applicantId, rows[0].id, rows[0].snapshot_sha256]),
      ).rejects.toMatchObject({ code: "23505" });
    });

    test("status and stored-object columns can only agree", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const c = await claim(a.applicantId);
      await expect(pool.query("update public.submission_receipts set status = 'finalized' where id = $1", [c.receipt_id])).rejects.toMatchObject({ code: "23514" });
      await expect(pool.query("update public.submission_receipts set storage_path = 'x/y.pdf' where id = $1", [c.receipt_id])).rejects.toMatchObject({ code: "23514" });
      await expect(pool.query("update public.submission_receipts set status = 'failed' where id = $1", [c.receipt_id])).rejects.toMatchObject({ code: "23514" });
    });

    test("deleting the applicant removes a finalized receipt with it (guarded cascade only)", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await finalizedReceipt(a.applicantId);
      await pool.query("delete from public.applicants where id = $1", [a.applicantId]);
      expect((await pool.query("select 1 from public.submission_receipts where applicant_id = $1", [a.applicantId])).rowCount).toBe(0);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("grants", () => {
    test("neither anonymous nor authenticated callers can use any receipt function or table", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const calls: [string, Record<string, unknown>][] = [
        ["claim_submission_receipt_generation", { p_applicant_id: a.applicantId, p_manual: false }],
        ["finalize_submission_receipt", { p_receipt_id: randomUUID(), p_claim_token: randomUUID(), p_storage_path: "x/y.pdf", p_pdf_sha256: PDF_SHA, p_byte_size: 1, p_generator_version: "v" }],
        ["fail_submission_receipt_generation", { p_receipt_id: randomUUID(), p_claim_token: randomUUID(), p_failure_code: "unexpected" }],
        ["list_submission_receipts_needing_generation", { p_limit: 5, p_applicant_ids: null }],
        ["office_get_submission_receipt", { p_applicant_id: a.applicantId, p_office_branch: "Mannheim" }],
        ["lohn_get_submission_receipt", { p_lohn_user_id: lohnMannheimId, p_applicant_id: a.applicantId }],
      ];
      for (const [name, args] of calls) {
        expectPermissionDenied(await anon.rpc(name, args));
      }
      expectPermissionDenied(await anon.from("submission_receipts").select("id"));
    });

    test("even the service role cannot write the table directly nor read the stored path or checksum", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await finalizedReceipt(a.applicantId);
      expectPermissionDenied(await client.from("submission_receipts").update({ status: "failed" }).eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("submission_receipts").delete().eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("submission_receipts").select("storage_path").eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("submission_receipts").select("pdf_sha256").eq("applicant_id", a.applicantId));
      const safe = await client.from("submission_receipts").select("status, byte_size").eq("applicant_id", a.applicantId);
      expect(safe.error).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("sweep", () => {
    test("lists due receipts only: missing, failed past backoff, interrupted - never finalized, live or backed-off", async () => {
      const missing = await createSubmittedApplicant(client, tracker);
      const done = await createSubmittedApplicant(client, tracker);
      const live = await createSubmittedApplicant(client, tracker);
      const backedOff = await createSubmittedApplicant(client, tracker);
      const failedDue = await createSubmittedApplicant(client, tracker);
      const interrupted = await createSubmittedApplicant(client, tracker);
      const exhausted = await createSubmittedApplicant(client, tracker);
      const noSnapshot = await createSyntheticApplicant(client);
      tracker.track(noSnapshot.applicantId);

      await finalizedReceipt(done.applicantId);
      await claim(live.applicantId);
      for (const [applicant, ago] of [[backedOff, "0 seconds"], [failedDue, "1 day"], [exhausted, "1 day"]] as const) {
        const c = await claim(applicant.applicantId);
        await client.rpc("fail_submission_receipt_generation", { p_receipt_id: c.receipt_id, p_claim_token: c.claim_token, p_failure_code: "unexpected" });
        await pool.query("update public.submission_receipts set last_attempt_at = now() - $2::interval where applicant_id = $1", [applicant.applicantId, ago]);
      }
      await pool.query("update public.submission_receipts set attempt_count = 5 where applicant_id = $1", [exhausted.applicantId]);
      await claim(interrupted.applicantId);
      await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where applicant_id = $1", [interrupted.applicantId]);

      // Scoped to this test's applicants: other suites run concurrently against the same database.
      const scope = [missing, done, live, backedOff, failedDue, interrupted, exhausted].map((a) => a.applicantId).concat(noSnapshot.applicantId);
      const { data } = await client.rpc("list_submission_receipts_needing_generation", { p_limit: 50, p_applicant_ids: scope });
      const due = new Set((data as { applicant_id: string }[]).map((row) => row.applicant_id));
      for (const included of [missing, failedDue, interrupted]) expect(due.has(included.applicantId)).toBe(true);
      for (const excluded of [done, live, backedOff, exhausted]) expect(due.has(excluded.applicantId)).toBe(false);
      expect(due.has(noSnapshot.applicantId)).toBe(false);
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("Office read", () => {
    const read = async (applicantId: string, branch: string | null = "Mannheim") =>
      client.rpc("office_get_submission_receipt", { p_applicant_id: applicantId, p_office_branch: branch });

    test("shows pending for a snapshot without receipt, then the lifecycle states", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      let row = expectRpcSuccess(await read(a.applicantId))[0];
      expect(row.state).toBe("pending");
      expect(row.receipt_id).toBeNull();
      expect(row.evidence_level).toBe("confirmed");

      const c = await claim(a.applicantId);
      expect(expectRpcSuccess(await read(a.applicantId))[0].state).toBe("generating");
      await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 minute' where id = $1", [c.receipt_id]);
      expect(expectRpcSuccess(await read(a.applicantId))[0].lease_expired).toBe(true);

      const c2 = await claim(a.applicantId, true);
      expectOk(await finalize(c2.receipt_id!, c2.claim_token!, a.applicantId));
      row = expectRpcSuccess(await read(a.applicantId))[0];
      expect(row.state).toBe("finalized");
      expect(row.pdf_sha256).toBe(PDF_SHA);
      expect(row.export_state).toBe("not_exported");
    });

    test("not_available for an applicant without snapshot; legacy evidence is reported as legacy_unconfirmed", async () => {
      const created = await createSyntheticApplicant(client);
      tracker.track(created.applicantId);
      expectRpcSuccess(await saveValidPersonalData(client, created.applicantId));
      expect(expectRpcSuccess(await read(created.applicantId))[0].state).toBe("not_available");

      const legacy = await createSubmittedApplicant(client, tracker, { evidence: "legacy" });
      expect(expectRpcSuccess(await read(legacy.applicantId))[0].evidence_level).toBe("legacy_unconfirmed");
    });

    test("another branch sees nothing, a missing branch is refused", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      expectRpcError(await read(a.applicantId, "Hannover"), "P0002");
      expectRpcError(await read(a.applicantId, null), "P0004");
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("Lohn read", () => {
    const read = (lohnUserId: string, applicantId: string) =>
      client.rpc("lohn_get_submission_receipt", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId });

    test("an applicant that is not exported is not visible to Lohn", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await finalizedReceipt(a.applicantId);
      expectRpcError(await read(lohnMannheimId, a.applicantId), "P0002");
    });

    test("once exported, Lohn of the same branch sees the same receipt reference as Office", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      const receiptId = await finalizedReceipt(a.applicantId);
      await markExportedForLohn(pool, a.applicantId);
      const lohn = expectRpcSuccess(await read(lohnMannheimId, a.applicantId))[0];
      const office = expectRpcSuccess(
        await client.rpc("office_get_submission_receipt", { p_applicant_id: a.applicantId, p_office_branch: "Mannheim" }),
      )[0];
      expect(lohn.state).toBe("finalized");
      expect(lohn.receipt_id).toBe(receiptId);
      expect(lohn.storage_path).toBe(office.storage_path);
      expect(lohn.pdf_sha256).toBe(office.pdf_sha256);
    });

    test("Lohn of another branch, and any user that is not a Lohn user, are refused", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await finalizedReceipt(a.applicantId);
      await markExportedForLohn(pool, a.applicantId);
      expectRpcError(await read(lohnHannoverId, a.applicantId), "P0002");
      expectRpcError(await read(plainUserId, a.applicantId), "42501");
      expectRpcError(await read(officeUserId, a.applicantId), "42501");
    });

    test("an applicant exported long ago but archived is no longer a work item", async () => {
      const a = await createSubmittedApplicant(client, tracker);
      await finalizedReceipt(a.applicantId);
      await markExportedForLohn(pool, a.applicantId);
      await pool.query("update public.applicants set status = 'archived' where id = $1", [a.applicantId]);
      expectRpcError(await read(lohnMannheimId, a.applicantId), "P0002");
    });
  });

  // ------------------------------------------------------------------------------------------
  describe("Zvoove export evidence for receipts", () => {
    async function exportedApplicantWithReceipt() {
      const exported = await createExportedApplicantForTest(client, tracker, officeUserId, { eu: true });
      const receiptId = await finalizedReceipt(exported.applicantId);
      const token = await acquireDocumentsOnlyClaim(client, exported.applicantId, officeUserId);
      return { ...exported, receiptId, token };
    }

    const record = (args: { token: string; applicantId: string; receiptId: string }, overrides: Record<string, unknown> = {}) =>
      client.rpc("zvoove_export_record_receipt_result", {
        p_claim_token: args.token,
        p_applicant_id: args.applicantId,
        p_submission_receipt_id: args.receiptId,
        p_sha256_checksum: PDF_SHA,
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
        p_document_route: "PE",
        p_status: "success",
        p_zvoove_kontakt_id: 7,
        p_zvoove_contact_id: 4711,
        p_zvoove_contact_db_id: 0,
        ...overrides,
      });

    test("records a success row that references the receipt and never an applicant document", async () => {
      const a = await exportedApplicantWithReceipt();
      expectRpcSuccess(await record(a));
      const { rows } = await pool.query(
        "select applicant_document_id, submission_receipt_id, document_route, status from public.applicant_zvoove_document_exports where submission_receipt_id = $1",
        [a.receiptId],
      );
      expect(rows).toEqual([{ applicant_document_id: null, submission_receipt_id: a.receiptId, document_route: "PE", status: "success" }]);
      const office = expectRpcSuccess(
        await client.rpc("office_get_submission_receipt", { p_applicant_id: a.applicantId, p_office_branch: "Mannheim" }),
      )[0];
      expect(office.export_state).toBe("exported");
    });

    test("only the receipt's own checksum can be recorded, only on route PE, only for its applicant", async () => {
      const a = await exportedApplicantWithReceipt();
      expectRpcError(await record(a, { p_sha256_checksum: "b".repeat(64) }), "P0002");
      expectRpcError(await record(a, { p_document_route: "AE" }), "P0004");
      expectRpcError(await record(a, { p_applicant_id: randomUUID() }), "P0002");
      expectRpcError(await record({ ...a, token: randomUUID() }), "P0002");
      const other = await createSubmittedApplicant(client, tracker);
      const otherReceipt = await finalizedReceipt(other.applicantId);
      expectRpcError(await record({ ...a, receiptId: otherReceipt }), "P0002");
    });

    test("an unfinalized receipt cannot be recorded as exported", async () => {
      const exported = await createExportedApplicantForTest(client, tracker, officeUserId, { eu: true });
      const c = await claim(exported.applicantId);
      const token = await acquireDocumentsOnlyClaim(client, exported.applicantId, officeUserId);
      expectRpcError(await record({ token, applicantId: exported.applicantId, receiptId: c.receipt_id! }), "P0002");
    });

    test("a row is evidence for exactly one thing: a document or a receipt", async () => {
      const a = await exportedApplicantWithReceipt();
      const { rows } = await pool.query("select id from public.applicant_zvoove_export_attempts where applicant_id = $1 limit 1", [a.applicantId]);
      const insert = (document: string | null, receipt: string | null) =>
        pool.query(
          `insert into public.applicant_zvoove_document_exports
             (export_attempt_id, applicant_document_id, submission_receipt_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status)
           values ($1, $2, $3, $4, 'candidate', 'x', 'PE', 'failed')`,
          [rows[0].id, document, receipt, PDF_SHA],
        );
      await expect(insert(null, null)).rejects.toMatchObject({ code: "23514" });
      await expect(insert(Object.values(a.documents)[0], a.receiptId)).rejects.toMatchObject({ code: "23514" });
      await expect(insert(null, a.receiptId)).resolves.toBeDefined();
    });

    test("a receipt row can only name route PE", async () => {
      const a = await exportedApplicantWithReceipt();
      const { rows } = await pool.query("select id from public.applicant_zvoove_export_attempts where applicant_id = $1 limit 1", [a.applicantId]);
      await expect(
        pool.query(
          `insert into public.applicant_zvoove_document_exports
             (export_attempt_id, submission_receipt_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status)
           values ($1, $2, $3, 'candidate', 'x', 'AE', 'failed')`,
          [rows[0].id, a.receiptId, PDF_SHA],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    test("idempotency: the exact (receipt, checksum, target, route) settles once; a failure leaves it retryable", async () => {
      const a = await exportedApplicantWithReceipt();
      expectRpcSuccess(await record(a, { p_status: "failed", p_error_code: "network_error", p_zvoove_kontakt_id: null, p_zvoove_contact_id: null, p_zvoove_contact_db_id: null, p_failure_stage: "file_upload" }));
      expectRpcSuccess(await record(a));
      const duplicate = await record(a);
      expect(duplicate.error?.code).toBe("23505");
      const office = expectRpcSuccess(
        await client.rpc("office_get_submission_receipt", { p_applicant_id: a.applicantId, p_office_branch: "Mannheim" }),
      )[0];
      expect(office.export_state).toBe("exported");
    });

    test("an uncertain outcome is reported as reconciliation_required and blocks a second settled row", async () => {
      const a = await exportedApplicantWithReceipt();
      expectRpcSuccess(await record(a, { p_status: "reconciliation_required", p_error_code: "network_error", p_failure_stage: "file_upload", p_zvoove_contact_id: null, p_zvoove_contact_db_id: null, p_zvoove_kontakt_id: 7 }));
      const office = expectRpcSuccess(
        await client.rpc("office_get_submission_receipt", { p_applicant_id: a.applicantId, p_office_branch: "Mannheim" }),
      )[0];
      expect(office.export_state).toBe("reconciliation_required");
      expect((await record(a)).error?.code).toBe("23505");
    });

    test("export evidence is durable: it blocks deleting the receipt's applicant (RESTRICT, like documents)", async () => {
      const a = await exportedApplicantWithReceipt();
      expectRpcSuccess(await record(a));
      await expect(pool.query("delete from public.applicants where id = $1", [a.applicantId])).rejects.toMatchObject({ code: "23503" });
    });

    test("the resolve function adopts a byte-identical file and releases an attested-absent one, receipt-scoped", async () => {
      const a = await exportedApplicantWithReceipt();
      expectRpcSuccess(await record(a, { p_status: "reconciliation_required", p_error_code: "network_error", p_failure_stage: "file_upload", p_zvoove_contact_id: null, p_zvoove_contact_db_id: null, p_zvoove_kontakt_id: 7 }));
      await pool.query("update public.applicant_zvoove_document_exports set created_at = now() - interval '1 hour' where submission_receipt_id = $1", [a.receiptId]);
      const resolve = (outcome: string, extra: Record<string, unknown> = {}) =>
        client.rpc("zvoove_resolve_receipt_export_by_evidence", {
          p_claim_token: a.token,
          p_applicant_id: a.applicantId,
          p_submission_receipt_id: a.receiptId,
          p_sha256_checksum: PDF_SHA,
          p_resolved_resource_type: "candidate",
          p_resolved_resource_id: "300000001",
          p_document_route: "PE",
          p_resolved_by: officeUserId,
          p_outcome: outcome,
          p_note: "Büro hat in zvoove nachgesehen",
          ...extra,
        });
      const released = expectRpcSuccess(await resolve("attested_absent"));
      expect(released[0].resolution).toBe("released");
      const office = expectRpcSuccess(
        await client.rpc("office_get_submission_receipt", { p_applicant_id: a.applicantId, p_office_branch: "Mannheim" }),
      )[0];
      expect(office.export_state).toBe("failed"); // retryable again
      expectRpcError(await resolve("attested_absent"), "P0003"); // nothing awaiting any more
    });
  });
});
