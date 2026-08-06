import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
} from "../../helpers/database";
import { generateSyntheticApplicantEmail, TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcSuccess } from "../../helpers/rpc";
import { hashResumeToken } from "@/lib/applicants/tokens";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("create_applicant_session", () => {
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

  test("creates an applicant + profile row atomically, with expected initial state", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    // service_role's SELECT grant on `applicants` covers only:
    // completed_at, current_step, email, id, phone, resume_token_hash,
    // resume_token_id, status, submitted_at (confirmed against the live
    // local grants) — created_at/updated_at/last_activity_at are
    // deliberately not among them, so this query only selects columns
    // service_role can actually read.
    const { data: rows, error } = await client
      .from("applicants")
      .select("id, email, status, current_step")
      .eq("id", applicantId);

    expect(error).toBeNull();
    expect(rows).toHaveLength(1);
    const applicant = rows![0];
    expect(applicant.email).toBe(email.toLowerCase());
    expect(applicant.status).toBe("in_progress");
    expect(applicant.current_step).toBe(1);

    // created_at/last_activity_at are outside service_role's SELECT
    // grant — verified instead via the privileged direct connection,
    // which is the only role that can read them.
    const { rows: pgRows } = await dbPool.query(
      "select created_at, last_activity_at from public.applicants where id = $1",
      [applicantId],
    );
    expect(pgRows).toHaveLength(1);
    expect(pgRows[0].created_at).toBeTruthy();
    expect(pgRows[0].last_activity_at).toBeTruthy();

    // Profile row exists (atomic creation) — confirmed via a real read,
    // not merely by the RPC not raising.
    const { data: profileRows, error: profileError } = await client
      .from("applicant_profiles")
      .select("applicant_id")
      .eq("applicant_id", applicantId);
    expect(profileError).toBeNull();
    expect(profileRows).toHaveLength(1);
  });

  test("stored resume-token hash differs from the raw token", async () => {
    const rawToken = "raw-token-" + randomUUID();
    const hash = hashResumeToken(rawToken);
    const email = generateSyntheticApplicantEmail();

    const result = await client.rpc("create_applicant_session", {
      p_email: email,
      p_phone: "+49 151 00000000",
      p_resume_token_hash: hash,
      p_resume_token_id: randomUUID(),
    });
    const applicantId = expectRpcSuccess(result) as string;
    tracker.track(applicantId);

    const { data } = await client
      .from("applicants")
      .select("resume_token_hash")
      .eq("id", applicantId)
      .single();

    expect(data?.resume_token_hash).toBe(hash);
    expect(data?.resume_token_hash).not.toBe(rawToken);
  });

  test("rejects a duplicate normalized email", async () => {
    const { email } = await createSyntheticApplicant(client);
    // Track the first row for cleanup even though we don't keep its id
    // directly — re-query it.
    const { data: firstRow } = await client.from("applicants").select("id").eq("email", email.toLowerCase()).single();
    if (firstRow) tracker.track(firstRow.id);

    const result = await client.rpc("create_applicant_session", {
      p_email: email,
      p_phone: "+49 151 11111111",
      p_resume_token_hash: `dup-${randomUUID()}`,
      p_resume_token_id: randomUUID(),
    });

    expect(result.error).not.toBeNull();
  });

  test("treats uppercase/whitespace-padded email as the same duplicate applicant", async () => {
    const baseEmail = generateSyntheticApplicantEmail();
    const first = await createSyntheticApplicant(client, { email: baseEmail });
    tracker.track(first.applicantId);

    const result = await client.rpc("create_applicant_session", {
      p_email: `  ${baseEmail.toUpperCase()}  `,
      p_phone: "+49 151 22222222",
      p_resume_token_hash: `dup-variant-${randomUUID()}`,
      p_resume_token_id: randomUUID(),
    });

    expect(result.error).not.toBeNull();
  });

  test("no partial applicant row survives a failed creation (duplicate email)", async () => {
    const { email, applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    await client.rpc("create_applicant_session", {
      p_email: email,
      p_phone: "+49 151 33333333",
      p_resume_token_hash: `dup-partial-${randomUUID()}`,
      p_resume_token_id: randomUUID(),
    });

    // Exactly one applicant row for this email — the failed attempt
    // left nothing behind.
    const { data: rows } = await client
      .from("applicants")
      .select("id")
      .eq("email", email.toLowerCase());
    expect(rows).toHaveLength(1);
  });

  test("anon cannot execute create_applicant_session", async () => {
    const anon = createTestAnonClient();
    const result = await anon.rpc("create_applicant_session", {
      p_email: generateSyntheticApplicantEmail(),
      p_phone: "+49 151 00000000",
      p_resume_token_hash: `anon-${randomUUID()}`,
      p_resume_token_id: randomUUID(),
    });
    expectPermissionDenied(result);
  });

  test("service_role can execute create_applicant_session", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expect(applicantId).toBeTruthy();
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip(
    "applicant-session RPC tests skipped: run `supabase start` and populate .env.test.local",
    () => {},
  );
}
