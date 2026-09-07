import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const VALID_ARGS = {
  p_belehrung_type: "sicherheitsbelehrung",
  p_template_version: "2026-08-28-v1",
  p_instruction_date: "2026-09-07",
  p_generated_file_sha256: "a".repeat(64),
  p_source_first_name: "Erika",
  p_source_last_name: "Musterfrau",
};

describe.skipIf(!hasIsolatedTestEnvironment)("create_applicant_belehrung RPC", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    // applicant_belehrungen has applicant_id ON DELETE RESTRICT — clear
    // any rows this file created for a tracked applicant before the
    // tracker's own cleanup deletes the applicant row, exactly like
    // belehrung-data-model.test.ts's own afterEach already does.
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      await dbPool.query(`delete from public.applicant_belehrungen where applicant_id = any($1::uuid[])`, [
        applicantIds,
      ]);
    }
    await tracker.cleanup(client, dbPool);
  });

  test("creates a valid issuance and returns the expected fields", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const id = crypto.randomUUID();

    const { data, error } = await client.rpc("create_applicant_belehrung", {
      p_id: id,
      p_applicant_id: applicantId,
      ...VALID_ARGS,
    });

    expect(error).toBeNull();
    const row = data![0];
    expect(row.id).toBe(id);
    expect(row.generated_storage_path).toBe(`applicants/${applicantId}/belehrungen/${id}.pdf`);
    expect(row.generated_at).toBeTruthy();
    expect(row.valid_until).toBe("2027-09-07"); // instruction_date + 1 year

    const { data: fullRow } = await client
      .from("applicant_belehrungen")
      .select(
        "id, applicant_id, belehrung_type, template_version, instruction_date, generated_file_sha256, recipient_email, source_first_name, source_last_name",
      )
      .eq("id", id)
      .single();
    expect(fullRow).toMatchObject({
      id,
      applicant_id: applicantId,
      belehrung_type: "sicherheitsbelehrung",
      template_version: "2026-08-28-v1",
      instruction_date: "2026-09-07",
      generated_file_sha256: "a".repeat(64),
      source_first_name: "Erika",
      source_last_name: "Musterfrau",
    });
  });

  test("recipient_email is derived from applicants.email, not accepted as a caller parameter", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const id = crypto.randomUUID();

    // No p_recipient_email parameter exists on this function at all — a
    // caller cannot pass one, let alone spoof a different applicant's
    // email. The derived value must equal exactly what applicants.email
    // holds for p_applicant_id.
    const { error } = await client.rpc("create_applicant_belehrung", {
      p_id: id,
      p_applicant_id: applicantId,
      ...VALID_ARGS,
    });
    expect(error).toBeNull();

    const { data: row } = await client
      .from("applicant_belehrungen")
      .select("recipient_email")
      .eq("id", id)
      .single();
    expect(row?.recipient_email).toBe(email);
  });

  test("both belehrung types are accepted", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    for (const belehrungType of ["sicherheitsbelehrung", "folgebelehrung"]) {
      const { error } = await client.rpc("create_applicant_belehrung", {
        p_id: crypto.randomUUID(),
        p_applicant_id: applicantId,
        ...VALID_ARGS,
        p_belehrung_type: belehrungType,
      });
      expect(error).toBeNull();
    }
  });

  test("computes generated_storage_path itself — a caller cannot influence it", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    const id = crypto.randomUUID();

    // create_applicant_belehrung has no p_generated_storage_path parameter at
    // all — this call would fail to even resolve the function overload if one
    // were required, confirming the path truly cannot be supplied by a caller.
    const { data, error } = await client.rpc("create_applicant_belehrung", {
      p_id: id,
      p_applicant_id: applicantId,
      ...VALID_ARGS,
    });
    expect(error).toBeNull();
    expect(data![0].generated_storage_path).toBe(`applicants/${applicantId}/belehrungen/${id}.pdf`);
  });

  test("invalid belehrung_type is rejected", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const { error } = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_belehrung_type: "infektionsbelehrung",
    });
    expect(error).not.toBeNull();
  });

  test("empty template_version is rejected", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const { error } = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_template_version: "",
    });
    expect(error).not.toBeNull();
  });

  test("empty source_first_name is rejected", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const { error } = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_source_first_name: "   ",
    });
    expect(error).not.toBeNull();
  });

  test("a non-existent instruction_date string is rejected (not a valid date)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const { error } = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_instruction_date: "2026-02-30",
    });
    expect(error).not.toBeNull();
  });

  test("non-existent applicant_id is rejected — caught by the recipient_email lookup itself, not silently accepted", async () => {
    const { error } = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: "00000000-0000-0000-0000-000000000000",
      ...VALID_ARGS,
    });
    expect(error).not.toBeNull();
  });

  test("uniqueness: a second insert with the exact same identity and instruction_date is rejected (23505)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const first = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
    });
    expect(first.error).toBeNull();

    const second = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(), // a different id — only the identity+date tuple must collide
      p_applicant_id: applicantId,
      ...VALID_ARGS,
    });
    expect(second.error).not.toBeNull();
    expect(second.error?.code).toBe("23505");

    const { data: rows } = await client
      .from("applicant_belehrungen")
      .select("id")
      .eq("applicant_id", applicantId);
    expect(rows).toHaveLength(1); // the loser's row was never actually created
  });

  test("uniqueness under real concurrency: two simultaneous identical requests collapse to exactly one surviving row", async () => {
    // Genuinely concurrent — both requests are in flight against the real
    // local Postgres at the same time, not sequential calls. Proves the
    // DB-enforced uniqueness constraint itself (not just the shape of a
    // single RPC error), which mock-only tests at the service layer
    // cannot demonstrate.
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const [first, second] = await Promise.all([
      client.rpc("create_applicant_belehrung", {
        p_id: crypto.randomUUID(),
        p_applicant_id: applicantId,
        ...VALID_ARGS,
      }),
      client.rpc("create_applicant_belehrung", {
        p_id: crypto.randomUUID(),
        p_applicant_id: applicantId,
        ...VALID_ARGS,
      }),
    ]);

    const results = [first, second];
    const succeeded = results.filter((r) => r.error === null);
    const failed = results.filter((r) => r.error !== null);

    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].error?.code).toBe("23505");

    const { data: rows } = await client
      .from("applicant_belehrungen")
      .select("id")
      .eq("applicant_id", applicantId);
    expect(rows).toHaveLength(1);
  });

  test("uniqueness: a later instruction_date for the same applicant/type/version/name is allowed (legitimate renewal)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const first = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_instruction_date: "2026-09-07",
    });
    expect(first.error).toBeNull();

    const renewal = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_instruction_date: "2027-09-10",
    });
    expect(renewal.error).toBeNull();

    const { data: rows } = await client
      .from("applicant_belehrungen")
      .select("id")
      .eq("applicant_id", applicantId);
    expect(rows).toHaveLength(2); // both the original and the renewal survive, independently
  });

  test("valid_until is correctly generated from instruction_date", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const { data, error } = await client.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: applicantId,
      ...VALID_ARGS,
      p_instruction_date: "2028-02-29", // leap day
    });
    expect(error).toBeNull();
    expect(data![0].valid_until).toBe("2029-02-28");
  });

  test("direct table INSERT via service_role remains unavailable — only the RPC can write", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);

    const { error } = await client.from("applicant_belehrungen").insert({
      applicant_id: applicantId,
      belehrung_type: "sicherheitsbelehrung",
      template_version: "2026-08-28-v1",
      instruction_date: "2026-09-07",
      generated_storage_path: "applicants/x/belehrungen/y.pdf",
      recipient_email: "x@example.invalid",
      source_first_name: "Erika",
      source_last_name: "Musterfrau",
    });
    expect(error).not.toBeNull();
    expect(error?.code).toBe("42501");
  });

  test("anon cannot execute the RPC at all", async () => {
    const { createTestAnonClient } = await import("../../helpers/database");
    const anon = createTestAnonClient();
    const { error } = await anon.rpc("create_applicant_belehrung", {
      p_id: crypto.randomUUID(),
      p_applicant_id: "00000000-0000-0000-0000-000000000000",
      ...VALID_ARGS,
    });
    expect(error).not.toBeNull();
    expect(error?.code).toBe("42501");
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("create_applicant_belehrung RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
