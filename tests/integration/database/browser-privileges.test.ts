import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";

// SEC-01 B: browser roles (anon, authenticated) hold exactly one privilege in the database: authenticated may read
// id, full_name, branch (and role) of the two staff tables, and row security limits that to the own active row.
// Everything else goes through the application server (service_role).
//
// A database built from the migrations is already closed, and CI starts without production's legacy default
// privileges, so the last block recreates production's grants and proves that the migration removes them.
// tests/upgrade/sec-01b/run.sh adds what a plain database cannot: objects owned by supabase_admin.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const MIGRATION = path.join(process.cwd(), "supabase/migrations/20261205090000_sec01b_privilege_hardening.sql");
const ASSERT_SQL = readFileSync(path.join(process.cwd(), "tests/upgrade/sec-01b/assert.sql"), "utf8");
const DRIFT_SQL = readFileSync(path.join(process.cwd(), "tests/upgrade/sec-01b/drift.sql"), "utf8");

describe.skipIf(!hasIsolatedTestEnvironment)("SEC-01 B — browser role privileges", () => {
  let pool: Pool;
  let service: SupabaseClient;
  const password = `Sec01b-${randomUUID()}-!Aa1`;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  const adminEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const ids: Record<string, string> = {};
  const sessions: [label: string, client: SupabaseClient][] = [];

  async function signIn(email: string): Promise<SupabaseClient> {
    const client = createTestAnonClient();
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw new Error(`sign-in failed: ${error.message}`);
    return client;
  }

  beforeAll(async () => {
    pool = createTestDatabasePool();
    service = createTestServiceRoleClient();
    ids.office = (await ensureTestOfficeUser(service, { email: officeEmail, password })).userId;
    ids.otherOffice = (await ensureTestOfficeUser(service, { email: otherOfficeEmail, password })).userId;
    ids.admin = (await ensureTestAdminUser(service, pool, { email: adminEmail, password })).userId;
    ids.lohn = (await ensureTestLohnUser(service, { email: lohnEmail, password })).userId;
    sessions.push(["anonymous", createTestAnonClient()]);
    sessions.push(["Office", await signIn(officeEmail)]);
    sessions.push(["Administrator", await signIn(adminEmail)]);
    sessions.push(["Lohn", await signIn(lohnEmail)]);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(service, officeEmail);
    await deleteTestOfficeUser(service, otherOfficeEmail);
    await deleteTestOfficeUser(service, adminEmail);
    await deleteTestLohnUser(service, lohnEmail);
    await pool.end();
  });

  describe("catalog", () => {
    test("browser roles and PUBLIC hold nothing but the two staff self-reads", async () => {
      const { rows } = await pool.query(ASSERT_SQL);
      expect(rows.map((row) => Object.values(row)[0])).toEqual([]);
    });

    test("the staff self-reads are exactly the intended columns, read-only, and no whole-table privilege", async () => {
      const { rows } = await pool.query<{ rel: string; role: string; priv: string; columns: string }>(
        `select t.rel, r as role, p as priv, string_agg(a.attname, ',' order by a.attname) as columns
           from unnest(array['office_users','lohn_users']) t(rel)
           cross join unnest(array['anon','authenticated']) r
           cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) p
           join pg_attribute a on a.attrelid = ('public.' || t.rel)::regclass and a.attnum > 0 and not a.attisdropped
          where has_column_privilege(r, ('public.' || t.rel)::regclass, a.attname, p)
          group by t.rel, r, p order by 1, 2, 3`,
      );
      expect(rows).toEqual([
        { rel: "lohn_users", role: "authenticated", priv: "SELECT", columns: "branch,full_name,id" },
        { rel: "office_users", role: "authenticated", priv: "SELECT", columns: "branch,full_name,id,role" },
      ]);
      const whole = await pool.query(
        `select r, t from unnest(array['anon','authenticated']) r cross join unnest(array['office_users','lohn_users']) t
          where has_table_privilege(r, 'public.' || t, 'select, insert, update, delete, truncate, references, trigger')`,
      );
      expect(whole.rows).toEqual([]);
    });

    test("the application server keeps its grants on the staff tables", async () => {
      const { rows } = await pool.query(
        `select t, has_column_privilege('service_role', ('public.' || t)::regclass, c, 'select') as ok
           from (values ('office_users', 'deactivated_at'), ('office_users', 'role'), ('lohn_users', 'branch')) v(t, c)`,
      );
      expect(rows.every((row) => row.ok === true)).toBe(true);
    });

    test("every table in public has row security enabled (nothing switches it on by itself in production)", async () => {
      const { rows } = await pool.query<{ relname: string }>(
        `select c.relname from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity order by 1`,
      );
      expect(rows).toEqual([]);
    });

    test("no default privilege of postgres reaches a browser role, so a new table or sequence is closed", async () => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("create table public.sec01b_probe (id serial primary key, note text)");
        const { rows } = await client.query(
          `select r, has_table_privilege(r, 'public.sec01b_probe', 'select, insert, update, delete, truncate') as t,
                  has_sequence_privilege(r, 'public.sec01b_probe_id_seq', 'usage, select, update') as s
             from unnest(array['anon', 'authenticated']) r`,
        );
        expect(rows).toEqual([
          { r: "anon", t: false, s: false },
          { r: "authenticated", t: false, s: false },
        ]);
      } finally {
        await client.query("rollback");
        client.release();
      }
    });
  });

  describe("through the API", () => {
    // table -> primary key column
    const tables: [string, string][] = [
      ["applicants", "id"],
      ["applicant_profiles", "applicant_id"],
      ["applicant_recovery_tokens", "id"],
      ["applicant_documents", "id"],
      ["applicant_office_workflow", "applicant_id"],
    ];

    test.each(["anonymous", "Office", "Administrator", "Lohn"])("%s: application tables refuse read, insert, update and delete (42501)", async (label) => {
      const client = sessions.find(([name]) => name === label)![1];
      for (const [table, key] of tables) {
        expect((await client.from(table).select("*").limit(1)).error?.code, `${label} select ${table}`).toBe("42501");
        expect((await client.from(table).insert({}).select()).error?.code, `${label} insert ${table}`).toBe("42501");
        expect((await client.from(table).update({}).eq(key, ZERO_UUID).select()).error?.code, `${label} update ${table}`).toBe("42501");
        expect((await client.from(table).delete().eq(key, ZERO_UUID).select()).error?.code, `${label} delete ${table}`).toBe("42501");
      }
    });

    test.each(["anonymous", "Office", "Administrator", "Lohn"])("%s: the staff tables refuse whole-row reads, writes and every other column (42501)", async (label) => {
      const client = sessions.find(([name]) => name === label)![1];
      for (const table of ["office_users", "lohn_users"]) {
        expect((await client.from(table).select("*").limit(1)).error?.code, `${label} select * ${table}`).toBe("42501");
        expect((await client.from(table).insert({ id: ZERO_UUID, full_name: "x", branch: "Mannheim" }).select()).error?.code, `${label} insert ${table}`).toBe("42501");
        expect((await client.from(table).update({ full_name: "x" }).eq("id", ZERO_UUID).select()).error?.code, `${label} update ${table}`).toBe("42501");
        expect((await client.from(table).delete().eq("id", ZERO_UUID).select()).error?.code, `${label} delete ${table}`).toBe("42501");
      }
      expect((await client.from("office_users").select("deactivated_at").limit(1)).error?.code, `${label} deactivated_at`).toBe("42501");
      expect((await client.from("lohn_users").select("created_at").limit(1)).error?.code, `${label} created_at`).toBe("42501");
    });

    test("anonymous cannot read the staff columns either", async () => {
      const anon = sessions[0][1];
      expect((await anon.from("office_users").select("id, full_name, branch, role").limit(1)).error?.code).toBe("42501");
      expect((await anon.from("lohn_users").select("id, full_name, branch").limit(1)).error?.code).toBe("42501");
    });

    test("each signed-in staff account reads its own row and nobody else's", async () => {
      const [, office] = sessions.find(([name]) => name === "Office")!;
      const [, admin] = sessions.find(([name]) => name === "Administrator")!;
      const [, lohn] = sessions.find(([name]) => name === "Lohn")!;

      const officeRows = await office.from("office_users").select("id, full_name, branch, role");
      expect(officeRows.error).toBeNull();
      expect(officeRows.data).toEqual([expect.objectContaining({ id: ids.office, role: "office" })]);

      const adminRows = await admin.from("office_users").select("id, full_name, branch, role");
      expect(adminRows.error).toBeNull();
      expect(adminRows.data).toEqual([expect.objectContaining({ id: ids.admin, role: "admin", branch: null })]);

      const lohnRows = await lohn.from("lohn_users").select("id, full_name, branch");
      expect(lohnRows.error).toBeNull();
      expect(lohnRows.data).toEqual([expect.objectContaining({ id: ids.lohn })]);

      // Another account's row is invisible, also when asked for by id; the two staff areas are separate.
      expect((await office.from("office_users").select("id").eq("id", ids.otherOffice)).data).toEqual([]);
      expect((await office.from("lohn_users").select("id").eq("id", ids.lohn)).data).toEqual([]);
      expect((await lohn.from("office_users").select("id").eq("id", ids.office)).data).toEqual([]);
      expect((await lohn.from("lohn_users").select("id").eq("id", randomUUID())).data).toEqual([]);
    });

    test("the application server key still reads and writes the application tables", async () => {
      const { error } = await service.from("applicants").select("id").limit(1);
      expect(error).toBeNull();
      const staff = await service.from("office_users").select("id, role, branch, deactivated_at").eq("id", ids.office);
      expect(staff.error).toBeNull();
      expect(staff.data).toHaveLength(1);
    });
  });

  describe("on a database that carries production's grants (rolled back)", () => {
    let client: PoolClient;

    beforeAll(async () => {
      client = await pool.connect();
    });
    afterAll(() => client.release());

    const violations = async () => (await client.query(ASSERT_SQL)).rows.map((row) => Object.values(row)[0] as string);
    const serviceGrants = async () =>
      (
        await client.query(
          `select 'r' as kind, c.oid::int8 as oid, x.privilege_type from pg_class c, aclexplode(c.relacl) x
            where c.relnamespace = 'public'::regnamespace and x.grantee = 'service_role'::regrole
           union all
           select 'f', p.oid::int8, x.privilege_type from pg_proc p, aclexplode(p.proacl) x
            where p.pronamespace = 'public'::regnamespace and x.grantee = 'service_role'::regrole
           order by 1, 2, 3`,
        )
      ).rows;

    test("the migration closes them, leaves service_role as it was, can be repeated, and the browser is refused", async () => {
      await client.query("begin");
      try {
        await client.query(DRIFT_SQL);
        const exposed = await violations();
        expect(exposed.length).toBeGreaterThan(100);
        expect(exposed.some((line) => /relation .* anon TRUNCATE/.test(line))).toBe(true);
        expect(exposed.some((line) => /function .* PUBLIC EXECUTE/.test(line))).toBe(true);
        const before = await serviceGrants();

        const migration = readFileSync(MIGRATION, "utf8");
        await client.query(migration);
        await client.query("drop table sec01b_effective_before"); // the run would otherwise find its own temporary table
        await client.query(migration);

        expect(await violations()).toEqual([]);
        expect(await serviceGrants()).toEqual(before);

        // A refused statement aborts the transaction, so each probe runs inside a savepoint.
        for (const [role, statement] of [
          ["anon", "select count(*) from public.applicants"],
          ["authenticated", "truncate table public.applicants"],
        ]) {
          await client.query("savepoint probe");
          await client.query(`set local role ${role}`);
          await expect(client.query(statement), `${role}: ${statement}`).rejects.toMatchObject({ code: "42501" });
          await client.query("rollback to savepoint probe");
        }
      } finally {
        await client.query("rollback");
      }
    });

    test("it refuses, and changes nothing, when another role would lose a right it held only through PUBLIC", async () => {
      await client.query("begin");
      try {
        await client.query(DRIFT_SQL);
        // service_role holds execute on this function only through PUBLIC; removing PUBLIC would take it away.
        await client.query("revoke all on function public.derive_is_eu_citizen_from_nationality(text) from service_role");
        const before = (await client.query("select has_function_privilege('service_role', 'public.derive_is_eu_citizen_from_nationality(text)', 'execute') as ok")).rows[0];
        expect(before.ok).toBe(true);

        await client.query("savepoint attempt");
        await expect(client.query(readFileSync(MIGRATION, "utf8"))).rejects.toThrow(/would lose privileges/);
        await client.query("rollback to savepoint attempt");

        // Nothing was applied by the refused run, and the explicit grant it asks for makes the next run pass.
        expect((await violations()).length).toBeGreaterThan(100);
        await client.query("grant execute on function public.derive_is_eu_citizen_from_nationality(text) to service_role");
        await client.query(readFileSync(MIGRATION, "utf8"));
        expect(await violations()).toEqual([]);
        expect((await client.query("select has_function_privilege('service_role', 'public.derive_is_eu_citizen_from_nationality(text)', 'execute') as ok")).rows[0].ok).toBe(true);
      } finally {
        await client.query("rollback");
      }
    });
  });
});
