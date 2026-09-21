import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

/**
 * A fresh, never-before-seen decimal resource id per test — this suite
 * never depends on the shared zvoove_inbound_checkpoint singleton (it
 * never touches ingestion/leases at all), but a fresh id per test still
 * avoids any cross-test interference from the table's own full unique
 * constraint on zvoove_resource_id.
 */
function freshResourceId(): string {
  // A realistic-shaped decimal id, still guaranteed unique per test run
  // (timestamp + random digits from a uuid), matching the exact lexical
  // shape (`^[1-9][0-9]*$`) real Zvoove candidate ids take.
  const randomDigits = randomUUID().replace(/\D/g, "").padEnd(6, "1").slice(0, 6);
  return `9${Date.now()}${randomDigits}`;
}

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove_inbound_admin_discover_candidate (T10)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const insertedResourceIds: string[] = [];

  afterEach(async () => {
    if (insertedResourceIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where zvoove_resource_id = any($1::text[])", [
        insertedResourceIds,
      ]);
      insertedResourceIds.length = 0;
    }
  });

  function callRpc(client: SupabaseClient, resourceId: string, actor: string, reason: string) {
    return client.rpc("zvoove_inbound_admin_discover_candidate", {
      p_zvoove_resource_id: resourceId,
      p_actor: actor,
      p_reason: reason,
    });
  }

  describe("first administrative discovery", () => {
    test("inserts a discovered row with exact administrative provenance", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      const data = expectRpcSuccess(await callRpc(client, resourceId, "production_operator", "T10 controlled test"))[0] as {
        id: string;
        zvoove_resource_id: string;
        status: string;
        already_existed: boolean;
      };

      expect(data.zvoove_resource_id).toBe(resourceId);
      expect(data.status).toBe("discovered");
      expect(data.already_existed).toBe(false);

      const row = await dbPool.query(
        "select status, discovery_source, discovery_actor, discovery_reason, applicant_id, zvoove_office_id from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0]).toMatchObject({
        status: "discovered",
        discovery_source: "administrative",
        discovery_actor: "production_operator",
        discovery_reason: "T10 controlled test",
        applicant_id: null,
        zvoove_office_id: null,
      });
    });

    test("trims actor and reason but never the resource id", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      expectRpcSuccess(await callRpc(client, resourceId, "  production_operator  ", "  T10 test  "));

      const row = await dbPool.query(
        "select discovery_actor, discovery_reason from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );
      expect(row.rows[0]).toEqual({ discovery_actor: "production_operator", discovery_reason: "T10 test" });
    });
  });

  describe("idempotency — duplicate calls never mutate an existing row", () => {
    test("duplicate administrative discovery is a true no-op", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      expectRpcSuccess(await callRpc(client, resourceId, "production_operator", "first call"));
      const before = await dbPool.query(
        "select id, status, discovery_actor, discovery_reason, updated_at from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );

      const second = expectRpcSuccess(
        await callRpc(client, resourceId, "someone_else", "a different reason entirely"),
      )[0] as { id: string; status: string; already_existed: boolean };

      expect(second.already_existed).toBe(true);
      expect(second.id).toBe(before.rows[0].id);
      expect(second.status).toBe("discovered");

      const after = await dbPool.query(
        "select id, status, discovery_actor, discovery_reason, updated_at from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );
      // Provenance from the FIRST call must survive untouched — the
      // second call's different actor/reason must never overwrite it.
      expect(after.rows[0]).toEqual(before.rows[0]);
    });

    test("does not mutate a row already discovered by the real changelog path", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      // Simulate the real changelog-path insert shape directly (this
      // suite must not depend on the shared ingestion checkpoint/lease
      // singleton every other T4 test already contends for) — same
      // columns the unmodified zvoove_inbound_discover_candidate()
      // itself would populate, discovery_source defaulting to 'changelog'.
      await dbPool.query("insert into public.zvoove_inbound_candidates (zvoove_resource_id) values ($1)", [
        resourceId,
      ]);
      const before = await dbPool.query(
        "select id, status, discovery_source, updated_at from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );
      expect(before.rows[0].discovery_source).toBe("changelog");

      const result = expectRpcSuccess(
        await callRpc(client, resourceId, "production_operator", "attempted re-discovery"),
      )[0] as { already_existed: boolean; status: string };

      expect(result.already_existed).toBe(true);
      expect(result.status).toBe("discovered");

      const after = await dbPool.query(
        "select id, status, discovery_source, discovery_actor, discovery_reason, updated_at from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );
      expect(after.rows[0].discovery_source).toBe("changelog");
      expect(after.rows[0].discovery_actor).toBeNull();
      expect(after.rows[0].discovery_reason).toBeNull();
      expect(after.rows[0].updated_at).toEqual(before.rows[0].updated_at);
    });

    test("does not mutate or reset a row already in a terminal status", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      await dbPool.query(
        "insert into public.zvoove_inbound_candidates (zvoove_resource_id, status) values ($1, 'imported')",
        [resourceId],
      );

      const result = expectRpcSuccess(
        await callRpc(client, resourceId, "production_operator", "attempted re-discovery of imported row"),
      )[0] as { already_existed: boolean; status: string };

      expect(result.already_existed).toBe(true);
      expect(result.status).toBe("imported");

      const after = await dbPool.query("select status from public.zvoove_inbound_candidates where zvoove_resource_id = $1", [
        resourceId,
      ]);
      expect(after.rows[0].status).toBe("imported");
    });
  });

  describe("automatic changelog discovery is unaffected", () => {
    test("a row inserted the same way zvoove_inbound_discover_candidate does defaults to changelog provenance", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      await dbPool.query("insert into public.zvoove_inbound_candidates (zvoove_resource_id) values ($1)", [
        resourceId,
      ]);

      const row = await dbPool.query(
        "select discovery_source, discovery_actor, discovery_reason from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
        [resourceId],
      );
      expect(row.rows[0]).toEqual({ discovery_source: "changelog", discovery_actor: null, discovery_reason: null });
    });
  });

  describe("schema CHECK constraints", () => {
    test("rejects a changelog row that somehow carries an actor or reason", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      await expect(
        dbPool.query(
          "insert into public.zvoove_inbound_candidates (zvoove_resource_id, discovery_source, discovery_actor) values ($1, 'changelog', 'someone')",
          [resourceId],
        ),
      ).rejects.toThrow(/discovery_provenance_check/);
    });

    test("rejects an administrative row missing actor or reason", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      await expect(
        dbPool.query(
          "insert into public.zvoove_inbound_candidates (zvoove_resource_id, discovery_source, discovery_actor, discovery_reason) values ($1, 'administrative', 'someone', null)",
          [resourceId],
        ),
      ).rejects.toThrow(/discovery_provenance_check/);
    });

    test("rejects an unrecognized discovery_source value", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);

      await expect(
        dbPool.query("insert into public.zvoove_inbound_candidates (zvoove_resource_id, discovery_source) values ($1, 'bogus')", [
          resourceId,
        ]),
      ).rejects.toThrow();
    });
  });

  describe("resource-id validation", () => {
    test.each([
      ["a representative valid positive decimal id", "900000001", true],
      ["empty string", "", false],
      ["whitespace only", "   ", false],
      ["purely alphabetic", "abc", false],
      ["mixed alphanumeric", "100abc", false],
      ["negative", "-1", false],
      ["decimal", "1.5", false],
      ["leading whitespace around an otherwise-valid id", " 900000001", false],
      ["trailing whitespace around an otherwise-valid id", "900000001 ", false],
      ["bare zero", "0", false],
      ["leading zero", "0900000001", false],
    ])("%s (%s) — accepted=%s", async (_label, candidate, shouldSucceed) => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();

      if (shouldSucceed) {
        insertedResourceIds.push(candidate);
        const data = expectRpcSuccess(await callRpc(client, candidate, "production_operator", "validation test"))[0] as {
          zvoove_resource_id: string;
        };
        expect(data.zvoove_resource_id).toBe(candidate);
      } else {
        expectRpcError(await callRpc(client, candidate, "production_operator", "validation test"), "P0004");
      }
    });

    test("rejects empty/whitespace-only actor and reason", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();

      expectRpcError(await callRpc(client, resourceId, "", "a real reason"), "P0004");
      expectRpcError(await callRpc(client, resourceId, "   ", "a real reason"), "P0004");
      expectRpcError(await callRpc(client, resourceId, "production_operator", ""), "P0004");
      expectRpcError(await callRpc(client, resourceId, "production_operator", "   "), "P0004");

      const row = await dbPool.query("select 1 from public.zvoove_inbound_candidates where zvoove_resource_id = $1", [
        resourceId,
      ]);
      expect(row.rows).toHaveLength(0);
    });
  });

  describe("grants", () => {
    test("anon cannot execute zvoove_inbound_admin_discover_candidate", async () => {
      const anon = createTestAnonClient();
      const result = await callRpc(anon, freshResourceId(), "production_operator", "grants test");
      expectPermissionDenied(result);
    });

    test("authenticated cannot execute zvoove_inbound_admin_discover_candidate", async () => {
      // No dedicated "authenticated" test client factory exists in this
      // suite (every sibling grants test in this codebase, e.g.
      // zvoove-inbound.test.ts's own T6 grants test, asserts only the
      // anon denial via a real client for the same reason) — asserted
      // here instead via a direct catalog check over the privileged
      // pool, exactly like the production rollout's own grants
      // verification did for this same function family.
      dbPool = createTestDatabasePool();
      const result = await dbPool.query(
        "select has_function_privilege('authenticated', 'public.zvoove_inbound_admin_discover_candidate(text,text,text)', 'EXECUTE') as can_execute",
      );
      expect(result.rows[0].can_execute).toBe(false);
    });

    test("service_role can execute zvoove_inbound_admin_discover_candidate", async () => {
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();
      const resourceId = freshResourceId();
      insertedResourceIds.push(resourceId);
      expectRpcSuccess(await callRpc(client, resourceId, "production_operator", "service_role smoke test"));
    });
  });
});
