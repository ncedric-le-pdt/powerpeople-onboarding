import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker, generateSyntheticApplicantEmail } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Recovery-token double-consumption (the other concurrency scenario
// this ticket asks for) is already tested with real Promise.all
// concurrency in tests/integration/database/recovery.test.ts — not
// duplicated here.
describe.skipIf(!hasIsolatedTestEnvironment)("concurrency", () => {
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

  test("duplicate normalized applicant creation: two concurrent calls for the same email, exactly one succeeds", async () => {
    const email = generateSyntheticApplicantEmail();

    const [a, b] = await Promise.all([
      client.rpc("create_applicant_session", {
        p_email: email,
        p_phone: "+49 151 00000001",
        p_resume_token_hash: `race-a-${randomUUID()}`,
        p_resume_token_id: randomUUID(),
      }),
      client.rpc("create_applicant_session", {
        p_email: email,
        p_phone: "+49 151 00000002",
        p_resume_token_hash: `race-b-${randomUUID()}`,
        p_resume_token_id: randomUUID(),
      }),
    ]);

    const successes = [a, b].filter((r) => r.error === null);
    const failures = [a, b].filter((r) => r.error !== null);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);

    const winner = successes[0].data as string;
    tracker.track(winner);

    const { data: rows } = await client.from("applicants").select("id").eq("email", email.toLowerCase());
    expect(rows).toHaveLength(1);
  });

  test("repeated requirement seeding: two concurrent seed calls for the same applicant produce no duplicates", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });

    const [a, b] = await Promise.all([
      client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }),
      client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }),
    ]);

    expect(a.error).toBeNull();
    expect(b.error).toBeNull();

    const { data: allRows } = await client
      .from("applicant_document_requirements")
      .select("document_type")
      .eq("applicant_id", applicantId);
    const types = (allRows ?? []).map((r) => r.document_type);
    expect(new Set(types).size).toBe(types.length);
    expect(types.sort()).toEqual(["identity_document", "infection_protection_instruction"]);
  });

  test("applicant + profile creation is atomic even under concurrent creation of different applicants", async () => {
    const emails = [generateSyntheticApplicantEmail(), generateSyntheticApplicantEmail(), generateSyntheticApplicantEmail()];

    const results = await Promise.all(
      emails.map((email) =>
        client.rpc("create_applicant_session", {
          p_email: email,
          p_phone: "+49 151 00000000",
          p_resume_token_hash: `atomic-${randomUUID()}`,
          p_resume_token_id: randomUUID(),
        }),
      ),
    );

    expect(results.every((r) => r.error === null)).toBe(true);
    const applicantIds = results.map((r) => r.data as string);
    applicantIds.forEach((id) => tracker.track(id));

    const { data: profileRows } = await client
      .from("applicant_profiles")
      .select("applicant_id")
      .in("applicant_id", applicantIds);
    expect(profileRows).toHaveLength(applicantIds.length);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("concurrency tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
