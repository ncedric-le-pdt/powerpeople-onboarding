import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { ensureReceiptRolloutActive } from "../../helpers/receipt-rollout";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";

// The privileged snapshot reader is bound to a live generation claim (EIN-02 hardening). The
// snapshot of a submission can only be read with the current, unexpired claim token of ITS receipt:
// not by applicant id, not with another applicant's token, not after the receipt is finalized.
// Synthetic data only; no snapshot content is printed or asserted beyond its hash.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type ClaimRow = { outcome: string; receipt_id: string | null; claim_token: string | null; submission_id: string | null };

describe.skipIf(!hasIsolatedTestEnvironment)("snapshot reader bound to a generation claim", { timeout: 60_000 }, () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await ensureReceiptRolloutActive(client);
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function claim(applicantId: string): Promise<ClaimRow> {
    const { data, error } = await client.rpc("claim_submission_receipt_generation", {
      p_applicant_id: applicantId,
      p_manual: true,
    });
    expect(error).toBeNull();
    return (data as ClaimRow[])[0];
  }

  async function read(receiptId: string | null, token: string | null) {
    return client.rpc("get_submission_evidence_for_claim", { p_receipt_id: receiptId, p_claim_token: token });
  }

  test("returns the snapshot of the claimed receipt, hash-consistent with the stored row", async () => {
    const a = await createSubmittedApplicant(client, tracker);
    const claimed = await claim(a.applicantId);
    expect(claimed.outcome).toBe("claimed");

    const { data, error } = await read(claimed.receipt_id, claimed.claim_token);
    expect(error).toBeNull();
    const rows = data as { submission_id: string; snapshot_sha256: string; snapshot_canonical: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].submission_id).toBe(claimed.submission_id);

    const stored = await pool.query(
      "select snapshot_sha256, snapshot_canonical from public.applicant_submissions where id = $1",
      [claimed.submission_id],
    );
    expect(rows[0].snapshot_sha256).toBe(stored.rows[0].snapshot_sha256);
    expect(rows[0].snapshot_canonical).toBe(stored.rows[0].snapshot_canonical);
  });

  test("returns nothing without the token, with a wrong token or for an unknown receipt", async () => {
    const a = await createSubmittedApplicant(client, tracker);
    const claimed = await claim(a.applicantId);

    for (const [receipt, token] of [
      [claimed.receipt_id, null],
      [claimed.receipt_id, "00000000-0000-4000-8000-000000000000"],
      ["00000000-0000-4000-8000-000000000000", claimed.claim_token],
      [null, claimed.claim_token],
    ] as const) {
      const { data, error } = await read(receipt, token);
      expect(error).toBeNull();
      expect(data).toEqual([]);
    }
  });

  test("another applicant's claim token cannot read this applicant's snapshot", async () => {
    const a = await createSubmittedApplicant(client, tracker);
    const b = await createSubmittedApplicant(client, tracker);
    const claimA = await claim(a.applicantId);
    const claimB = await claim(b.applicantId);

    expect((await read(claimB.receipt_id, claimA.claim_token)).data).toEqual([]);
    expect((await read(claimA.receipt_id, claimB.claim_token)).data).toEqual([]);
    expect(((await read(claimA.receipt_id, claimA.claim_token)).data as unknown[]).length).toBe(1);
  });

  test("an expired lease reads nothing", async () => {
    const a = await createSubmittedApplicant(client, tracker);
    const claimed = await claim(a.applicantId);
    await pool.query("update public.submission_receipts set lease_expires_at = now() - interval '1 second' where id = $1", [
      claimed.receipt_id,
    ]);
    expect((await read(claimed.receipt_id, claimed.claim_token)).data).toEqual([]);
  });

  test("a finalized receipt can no longer be read, and no new token is issued for it", async () => {
    const a = await createSubmittedApplicant(client, tracker);
    const claimed = await claim(a.applicantId);
    const { error } = await client.rpc("finalize_submission_receipt", {
      p_receipt_id: claimed.receipt_id,
      p_claim_token: claimed.claim_token,
      p_storage_path: `${a.applicantId}/test.pdf`,
      p_pdf_sha256: "a".repeat(64),
      p_byte_size: 10,
      p_generator_version: "test",
    });
    expect(error).toBeNull();

    expect((await read(claimed.receipt_id, claimed.claim_token)).data).toEqual([]);
    const again = await claim(a.applicantId);
    expect(again.outcome).toBe("already_finalized");
    expect(again.claim_token).toBeNull();
    expect((await read(again.receipt_id, again.claim_token)).data).toEqual([]);
  });

  test("not executable by anon or authenticated; function is a pinned-search-path SECURITY DEFINER", async () => {
    const a = await createSubmittedApplicant(client, tracker);
    const claimed = await claim(a.applicantId);

    const denied = await anon.rpc("get_submission_evidence_for_claim", {
      p_receipt_id: claimed.receipt_id,
      p_claim_token: claimed.claim_token,
    });
    expect(denied.error).not.toBeNull();
    expect(denied.data).toBeNull();

    const meta = await pool.query(
      `select p.prosecdef, p.proconfig, p.proacl::text as acl
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'get_submission_evidence_for_claim'`,
    );
    expect(meta.rows).toHaveLength(1);
    expect(meta.rows[0].prosecdef).toBe(true);
    expect(meta.rows[0].proconfig).toContain('search_path=""');
    expect(meta.rows[0].acl).toContain("service_role=X");
    expect(meta.rows[0].acl).not.toMatch(/anon=|authenticated=|(^|[{,])=X/);

    // The metadata-only column grants on the table itself are unchanged: no snapshot column is readable.
    const columns = await pool.query(
      `select column_name from information_schema.column_privileges
       where table_schema = 'public' and table_name = 'applicant_submissions' and grantee = 'service_role'`,
    );
    const granted = columns.rows.map((row: { column_name: string }) => row.column_name);
    expect(granted).not.toContain("snapshot");
    expect(granted).not.toContain("snapshot_canonical");
  });
});
