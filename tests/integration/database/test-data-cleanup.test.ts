import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// The tracker also clears the applicant's private receipt folder after the delete (EIN-02); this
// replay has none, so an empty storage stub is enough.
const noReceiptStorage = {
  storage: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ error: null }) }) },
} as unknown as SupabaseClient;

// Regression for the E2E "left synthetic data behind" failure: the
// tracker's applicant delete (parent first, cascading to
// applicant_recovery_tokens) used to lose a deadlock against a still
// running consume_applicant_recovery_token (token row first, then the
// applicant row) and leave the applicant behind. This replays exactly
// that interleaving with a second connection.
describe.skipIf(!hasIsolatedTestEnvironment)("TestApplicantTracker cleanup vs. a concurrent token consumption", () => {
  let client: SupabaseClient;
  let dbPool: Pool;

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterAll(async () => {
    await dbPool.end();
  });

  test("the applicant is still deleted when cleanup is chosen as the deadlock victim", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    const { rows } = await dbPool.query<{ id: string }>(
      "insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at) values ($1, $2, now() + interval '1 hour') returning id",
      [applicantId, randomBytes(32).toString("hex")],
    );
    const tokenId = rows[0].id;

    const consumer: PoolClient = await dbPool.connect();
    const tracker = new TestApplicantTracker();
    tracker.track(applicantId);
    try {
      // consume_applicant_recovery_token, step 1: lock the token row.
      await consumer.query("begin");
      await consumer.query("update public.applicant_recovery_tokens set consumed_at = now() where id = $1", [tokenId]);

      // The tracker's cleanup starts and blocks on the token row.
      const cleanup = tracker.cleanup(noReceiptStorage, dbPool);
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Step 2: lock the applicant row, completing the cycle. Postgres
      // aborts one side; the consumption must not be the one that loses
      // here in this replay, because cleanup is already waiting.
      await consumer.query("update public.applicants set last_activity_at = now() where id = $1", [applicantId]);
      await consumer.query("commit");

      await expect(cleanup).resolves.toBeUndefined();
    } finally {
      await consumer.query("rollback").catch(() => {});
      consumer.release();
      await dbPool.query("delete from public.applicants where id = $1", [applicantId]);
    }

    const { rows: left } = await dbPool.query("select 1 from public.applicants where id = $1", [applicantId]);
    expect(left).toEqual([]);
  });
});
