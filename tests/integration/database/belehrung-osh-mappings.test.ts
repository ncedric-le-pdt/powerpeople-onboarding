import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("belehrung_osh_mappings (BEL-P4)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterAll(async () => {
    await dbPool.query(`delete from public.belehrung_osh_mappings`);
    await dbPool.end();
  });

  test("is empty by default: nothing is seeded", async () => {
    const { rows } = await dbPool.query(`select count(*)::int as n from public.belehrung_osh_mappings`);
    expect(rows[0].n).toBe(0);
  });

  test("service_role can write only through the validate function, and can read", async () => {
    const direct = await client
      .from("belehrung_osh_mappings")
      .insert({ training: "sicherheit", osh_type: "safety", osh_key: "4", catalog_name: "n", validated_by: "t" });
    expect(direct.error?.code).toBe("42501");

    const ok = await client.rpc("internal_belehrung_osh_mapping_validate", {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "Name", p_validated_by: "owner",
    });
    expect(ok.error).toBeNull();
    const read = await client.from("belehrung_osh_mappings").select("*").eq("training", "sicherheit").single();
    expect(read.data).toMatchObject({ osh_type: "safety", osh_key: "4", catalog_name: "Name", validated_by: "owner" });
    expect(read.data?.validated_at).toBeTruthy();

    // Re-validation replaces the single row for the training.
    await client.rpc("internal_belehrung_osh_mapping_validate", {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "5", p_catalog_name: "Name2", p_validated_by: "owner2",
    });
    const { rows } = await dbPool.query(`select osh_key from public.belehrung_osh_mappings where training = 'sicherheit'`);
    expect(rows).toEqual([{ osh_key: "5" }]);
  });

  test("rejects an over-long key, an unknown training and an unknown type", async () => {
    const base = { p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "n", p_validated_by: "t" };
    expectRpcError(await client.rpc("internal_belehrung_osh_mapping_validate", { ...base, p_osh_key: "12345678901" }), "P0004");
    expectRpcError(await client.rpc("internal_belehrung_osh_mapping_validate", { ...base, p_training: "x" }), "P0004");
    expectRpcError(await client.rpc("internal_belehrung_osh_mapping_validate", { ...base, p_osh_type: "x" }), "P0004");
  });

  test("anon cannot read or call", async () => {
    const anon = createTestAnonClient();
    expect((await anon.from("belehrung_osh_mappings").select("*")).error?.code).toBe("42501");
    const r = await anon.rpc("internal_belehrung_osh_mapping_validate", {
      p_training: "sicherheit", p_osh_type: "safety", p_osh_key: "4", p_catalog_name: "n", p_validated_by: "t",
    });
    expect(r.error?.code).toBe("42501");
  });
});
