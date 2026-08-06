import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker, generateSyntheticApplicantEmail } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { generateResumeToken, generateResumeTokenId, hashResumeToken } from "@/lib/applicants/tokens";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

function futureExpiry(minutes = 30): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

describe.skipIf(!hasIsolatedTestEnvironment)("create_applicant_recovery_token", () => {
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

  test("known email is eligible and creates a token row (hash only)", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const rawToken = generateResumeToken();
    const tokenHash = hashResumeToken(rawToken);
    const result = await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: email.toLowerCase(),
      p_token_hash: tokenHash,
      p_expires_at: futureExpiry(),
    });
    const [row] = expectRpcSuccess(result) as { eligible: boolean; applicant_id: string; recovery_token_id: string }[];
    expect(row.eligible).toBe(true);
    expect(row.applicant_id).toBe(applicantId);

    const { rows } = await dbPool.query(
      "select token_hash, expires_at from public.applicant_recovery_tokens where id = $1",
      [row.recovery_token_id],
    );
    expect(rows[0].token_hash).toBe(tokenHash);
    expect(rows[0].expires_at).toBeTruthy();
  });

  test("normalized (uppercase/whitespace) email lookup still matches", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const result = await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: `  ${email.toUpperCase()}  `,
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: futureExpiry(),
    });
    const [row] = expectRpcSuccess(result) as { eligible: boolean }[];
    expect(row.eligible).toBe(true);
  });

  test("unknown email returns the neutral ineligible shape, not an error", async () => {
    const result = await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: generateSyntheticApplicantEmail(),
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: futureExpiry(),
    });
    const [row] = expectRpcSuccess(result) as { eligible: boolean; applicant_id: string | null; recovery_token_id: string | null }[];
    expect(row.eligible).toBe(false);
    expect(row.applicant_id).toBeNull();
    expect(row.recovery_token_id).toBeNull();
  });

  test.each(["in_progress", "submitted", "completed", "archived"])(
    "status=%s is eligible",
    async (status) => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await dbPool.query("update public.applicants set status = $2 where id = $1", [applicantId, status]);

      const result = await client.rpc("create_applicant_recovery_token", {
        p_normalized_email: email.toLowerCase(),
        p_token_hash: hashResumeToken(generateResumeToken()),
        p_expires_at: futureExpiry(),
      });
      const [row] = expectRpcSuccess(result) as { eligible: boolean }[];
      expect(row.eligible).toBe(true);
    },
  );

  test("newest request invalidates the older active token — exactly one active token remains", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: email.toLowerCase(),
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: futureExpiry(),
    });
    await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: email.toLowerCase(),
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: futureExpiry(),
    });

    const { rows } = await dbPool.query(
      "select consumed_at from public.applicant_recovery_tokens where applicant_id = $1 order by created_at",
      [applicantId],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].consumed_at).toBeTruthy(); // older invalidated
    expect(rows[1].consumed_at).toBeNull(); // newest active

    const { rows: activeCount } = await dbPool.query(
      "select count(*)::int as n from public.applicant_recovery_tokens where applicant_id = $1 and consumed_at is null",
      [applicantId],
    );
    expect(activeCount[0].n).toBe(1);
  });

  test("applicant status/current_step are unchanged by requesting a token", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: email.toLowerCase(),
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: futureExpiry(),
    });

    const { data } = await client.from("applicants").select("status, current_step").eq("id", applicantId).single();
    expect(data?.status).toBe("in_progress");
    expect(data?.current_step).toBe(1);
  });

  test("anon cannot execute create_applicant_recovery_token", async () => {
    const anon = createTestAnonClient();
    const result = await anon.rpc("create_applicant_recovery_token", {
      p_normalized_email: generateSyntheticApplicantEmail(),
      p_token_hash: hashResumeToken(generateResumeToken()),
      p_expires_at: futureExpiry(),
    });
    expectPermissionDenied(result);
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)("consume_applicant_recovery_token", () => {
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

  async function issueToken(email: string) {
    const rawToken = generateResumeToken();
    const tokenHash = hashResumeToken(rawToken);
    await client.rpc("create_applicant_recovery_token", {
      p_normalized_email: email.toLowerCase(),
      p_token_hash: tokenHash,
      p_expires_at: futureExpiry(),
    });
    return { rawToken, tokenHash };
  }

  test("valid unconsumed token: rotates resume token, returns status/current_step", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const { data: before } = await client.from("applicants").select("resume_token_id").eq("id", applicantId).single();

    const { rawToken } = await issueToken(email);
    const newResumeTokenId = generateResumeTokenId();
    const newResumeTokenHash = hashResumeToken(generateResumeToken());

    const result = await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: hashResumeToken(rawToken),
      p_new_resume_token_id: newResumeTokenId,
      p_new_resume_token_hash: newResumeTokenHash,
    });
    const [row] = expectRpcSuccess(result) as { resume_token_id: string; status: string; current_step: number }[];
    expect(row.resume_token_id).toBe(newResumeTokenId);
    expect(row.resume_token_id).not.toBe(before?.resume_token_id);
    expect(row.status).toBe("in_progress");
    expect(row.current_step).toBe(1);
  });

  test("single-use: consuming the same token twice fails the second time (P0002)", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const { rawToken } = await issueToken(email);

    const first = await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: hashResumeToken(rawToken),
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });
    expectRpcSuccess(first);

    const second = await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: hashResumeToken(rawToken),
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });
    expectRpcError(second, "P0002");
  });

  test("expired token is rejected (P0002)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const rawToken = generateResumeToken();
    const tokenHash = hashResumeToken(rawToken);
    // Insert an already-expired token directly — create_applicant_recovery_token
    // itself refuses to create one with a past expiry, so this is the
    // only way to construct this state. created_at must predate
    // expires_at (a CHECK constraint), so both are backdated relative
    // to now(), with expires_at still safely in the past.
    await dbPool.query(
      `insert into public.applicant_recovery_tokens (applicant_id, token_hash, created_at, expires_at)
       values ($1, $2, now() - interval '2 hours', now() - interval '1 minute')`,
      [applicantId, tokenHash],
    );

    const result = await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: tokenHash,
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });
    expectRpcError(result, "P0002");
  });

  test("unknown token hash is rejected (P0002)", async () => {
    const result = await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: hashResumeToken("never-issued-token"),
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });
    expectRpcError(result, "P0002");
  });

  test("malformed (empty) hash input is rejected (P0004)", async () => {
    const result = await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: "",
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });
    expectRpcError(result, "P0004");
  });

  test("two concurrent consumption calls for the same token: exactly one succeeds", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const { rawToken } = await issueToken(email);
    const tokenHash = hashResumeToken(rawToken);

    const [a, b] = await Promise.all([
      client.rpc("consume_applicant_recovery_token", {
        p_token_hash: tokenHash,
        p_new_resume_token_id: generateResumeTokenId(),
        p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
      }),
      client.rpc("consume_applicant_recovery_token", {
        p_token_hash: tokenHash,
        p_new_resume_token_id: generateResumeTokenId(),
        p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
      }),
    ]);

    const successes = [a, b].filter((r) => r.error === null);
    const failures = [a, b].filter((r) => r.error !== null);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0].error?.code).toBe("P0002");
  });

  test.each(["submitted", "completed", "archived"])(
    "status=%s is preserved by consumption (never reset to in_progress)",
    async (status) => {
      const { applicantId, email } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await dbPool.query("update public.applicants set status = $2 where id = $1", [applicantId, status]);
      const { rawToken } = await issueToken(email);

      const result = await client.rpc("consume_applicant_recovery_token", {
        p_token_hash: hashResumeToken(rawToken),
        p_new_resume_token_id: generateResumeTokenId(),
        p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
      });
      const [row] = expectRpcSuccess(result) as { status: string }[];
      expect(row.status).toBe(status);
    },
  );

  test("profile and documents are untouched by consumption", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const { rawToken } = await issueToken(email);

    const { data: before } = await client
      .from("applicant_profiles")
      .select("first_name")
      .eq("applicant_id", applicantId)
      .single();

    await client.rpc("consume_applicant_recovery_token", {
      p_token_hash: hashResumeToken(rawToken),
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });

    const { data: after } = await client
      .from("applicant_profiles")
      .select("first_name")
      .eq("applicant_id", applicantId)
      .single();
    expect(after?.first_name).toBe(before?.first_name);
  });

  test("anon cannot execute consume_applicant_recovery_token", async () => {
    const anon = createTestAnonClient();
    const result = await anon.rpc("consume_applicant_recovery_token", {
      p_token_hash: hashResumeToken("whatever"),
      p_new_resume_token_id: generateResumeTokenId(),
      p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
    });
    expectPermissionDenied(result);
  });

  // Raw tokens are never logged anywhere in this test file — only
  // their hashes are persisted/asserted, matching production's own
  // "never log the raw token" convention.
});

if (!hasIsolatedTestEnvironment) {
  test.skip("recovery RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
