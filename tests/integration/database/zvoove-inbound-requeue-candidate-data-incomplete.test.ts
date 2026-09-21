import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

function freshResourceId(): string {
  const randomDigits = randomUUID().replace(/\D/g, "").padEnd(6, "1").slice(0, 6);
  return `9${Date.now()}${randomDigits}`;
}

type FixtureOverrides = {
  status?: string;
  discoverySource?: "changelog" | "administrative";
  discoveryActor?: string | null;
  discoveryReason?: string | null;
  attemptCount?: number;
  lastErrorCode?: string | null;
  applicantId?: string | null;
};

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove_inbound_requeue_candidate_data_incomplete (T10.1)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const insertedIds: string[] = [];

  afterEach(async () => {
    if (insertedIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [insertedIds]);
      insertedIds.length = 0;
    }
  });

  /** Inserts a synthetic zvoove_inbound_candidates row and returns its id. */
  async function insertFixture(overrides: FixtureOverrides = {}): Promise<string> {
    const {
      status = "candidate_data_incomplete",
      discoverySource = "changelog",
      discoveryActor = null,
      discoveryReason = null,
      attemptCount = 1,
      lastErrorCode = "candidate_data_incomplete",
      applicantId = null,
    } = overrides;

    const result = await dbPool.query(
      `insert into public.zvoove_inbound_candidates
         (zvoove_resource_id, status, discovery_source, discovery_actor, discovery_reason,
          attempt_count, last_error_code, applicant_id, zvoove_office_id, last_attempted_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       returning id`,
      [
        freshResourceId(),
        status,
        discoverySource,
        discoveryActor,
        discoveryReason,
        attemptCount,
        lastErrorCode,
        applicantId,
        100,
      ],
    );
    const id = result.rows[0].id as string;
    insertedIds.push(id);
    return id;
  }

  async function fetchRow(id: string) {
    const result = await dbPool.query(
      `select id, zvoove_resource_id, zvoove_office_id, status, claim_token, claimed_at,
              attempt_count, last_attempted_at, last_error_code, applicant_id,
              discovery_source, discovery_actor, discovery_reason
       from public.zvoove_inbound_candidates where id = $1`,
      [id],
    );
    return result.rows[0];
  }

  function callRpc(client: SupabaseClient, id: string | null) {
    return client.rpc("zvoove_inbound_requeue_candidate_data_incomplete", { p_id: id });
  }

  test("1-6: requeues a candidate_data_incomplete row by exact UUID, preserving attempt_count/applicant_id/resource identity", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const applicantId = null; // no real applicant FK needed to prove preservation of the column itself
    const id = await insertFixture({ attemptCount: 3, lastErrorCode: "candidate_data_incomplete", applicantId });
    const before = await fetchRow(id);
    expect(before.status).toBe("candidate_data_incomplete");

    const data = expectRpcSuccess(await callRpc(client, id))[0] as { id: string };
    expect(data.id).toBe(id);

    const after = await fetchRow(id);
    expect(after.status).toBe("discovered"); // 2
    expect(after.claim_token).toBeNull(); // 3
    expect(after.claimed_at).toBeNull(); // 3
    expect(after.attempt_count).toBe(before.attempt_count); // 4
    expect(after.applicant_id).toBe(before.applicant_id); // 5
    expect(after.zvoove_resource_id).toBe(before.zvoove_resource_id); // 6
    expect(after.zvoove_office_id).toBe(before.zvoove_office_id);
  });

  test("7: administrative discovery provenance is preserved across requeue", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const id = await insertFixture({
      discoverySource: "administrative",
      discoveryActor: "production_operator",
      discoveryReason: "T10.1 test fixture",
    });

    expectRpcSuccess(await callRpc(client, id));

    const after = await fetchRow(id);
    expect(after.discovery_source).toBe("administrative");
    expect(after.discovery_actor).toBe("production_operator");
    expect(after.discovery_reason).toBe("T10.1 test fixture");
  });

  test("8: changelog discovery provenance is preserved across requeue", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const id = await insertFixture({ discoverySource: "changelog" });

    expectRpcSuccess(await callRpc(client, id));

    const after = await fetchRow(id);
    expect(after.discovery_source).toBe("changelog");
    expect(after.discovery_actor).toBeNull();
    expect(after.discovery_reason).toBeNull();
  });

  test("last_error_code and last_attempted_at are preserved, not cleared, matching the established requeue convention", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const id = await insertFixture({ lastErrorCode: "candidate_data_incomplete" });
    const before = await fetchRow(id);

    expectRpcSuccess(await callRpc(client, id));

    const after = await fetchRow(id);
    expect(after.last_error_code).toBe("candidate_data_incomplete");
    expect(after.last_attempted_at).toEqual(before.last_attempted_at);
  });

  test("9: two candidate_data_incomplete rows exist — only the targeted one is modified", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const targetId = await insertFixture({ attemptCount: 1 });
    const otherId = await insertFixture({ attemptCount: 5, lastErrorCode: "candidate_data_incomplete" });
    const otherBefore = await fetchRow(otherId);

    const data = expectRpcSuccess(await callRpc(client, targetId))[0] as { id: string };
    expect(data.id).toBe(targetId);

    const targetAfter = await fetchRow(targetId);
    expect(targetAfter.status).toBe("discovered");

    const otherAfter = await fetchRow(otherId);
    expect(otherAfter).toEqual(otherBefore);
    expect(otherAfter.status).toBe("candidate_data_incomplete");
  });

  describe("fails closed on any status other than candidate_data_incomplete", () => {
    test.each([
      ["office_unmapped", "office_unmapped"],
      ["imported", "imported"],
      ["candidate_not_found", "candidate_not_found"],
      ["discovered", "discovered"],
      ["processing_failed", "processing_failed"],
      ["import_failed", "import_failed"],
      ["identity_conflict", "identity_conflict"],
    ])("10-12: a %s row with the supplied UUID is rejected and left unchanged", async (_label, status) => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const id = await insertFixture({ status, lastErrorCode: status === "discovered" ? null : status });
      const before = await fetchRow(id);

      expectRpcError(await callRpc(client, id), "P0002");

      const after = await fetchRow(id);
      expect(after).toEqual(before);
      expect(after.status).toBe(status);
    });
  });

  test("13: an unknown UUID fails closed", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    expectRpcError(await callRpc(client, randomUUID()), "P0002");
  });

  test("14: a null p_id fails closed", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    expectRpcError(await callRpc(client, null), "P0004");
  });

  describe("grants", () => {
    test("15: anon cannot execute", async () => {
      const anon = createTestAnonClient();
      expectPermissionDenied(await callRpc(anon, randomUUID()));
    });

    test("16: authenticated cannot execute", async () => {
      dbPool = createTestDatabasePool();
      const result = await dbPool.query(
        "select has_function_privilege('authenticated', 'public.zvoove_inbound_requeue_candidate_data_incomplete(uuid)', 'EXECUTE') as can_execute",
      );
      expect(result.rows[0].can_execute).toBe(false);
    });

    test("17: service_role can execute", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const id = await insertFixture();
      expectRpcSuccess(await callRpc(client, id));
    });
  });

  test("18: a second invocation after a successful transition fails closed — the row is no longer candidate_data_incomplete", async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const id = await insertFixture();

    expectRpcSuccess(await callRpc(client, id));
    const afterFirst = await fetchRow(id);
    expect(afterFirst.status).toBe("discovered");

    expectRpcError(await callRpc(client, id), "P0002");

    const afterSecond = await fetchRow(id);
    expect(afterSecond).toEqual(afterFirst);
  });
});
