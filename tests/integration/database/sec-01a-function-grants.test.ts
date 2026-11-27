import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";

// SEC-01 A: four SECURITY DEFINER applicant functions are for the application server only. A database built from
// the migrations is already closed, so the last block recreates the grants found in production and proves that
// the migration removes them.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const SIGNATURES = [
  "public.complete_documents_step(uuid)",
  "public.create_applicant_recovery_token(text,text,timestamptz)",
  "public.update_additional_info(uuid,text,text,text,date,date)",
  "public.update_address(uuid,text,text,text,text,text,text,text)",
];
const NAMES = SIGNATURES.map((signature) => signature.slice("public.".length, signature.indexOf("(")));
const MIGRATION = path.join(process.cwd(), "supabase/migrations/20261201090000_sec01a_function_grants.sql");

function calls(applicantId: string, email: string): [string, Record<string, unknown>][] {
  return [
    ["complete_documents_step", { p_applicant_id: applicantId }],
    [
      "create_applicant_recovery_token",
      {
        p_normalized_email: email,
        p_token_hash: randomUUID().replaceAll("-", ""),
        p_expires_at: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
      },
    ],
    [
      "update_additional_info",
      {
        p_applicant_id: applicantId,
        p_insurance_type: null,
        p_insurance_status: null,
        p_provider_name: null,
        p_residence_permit_valid_until: null,
        p_work_permit_valid_until: null,
      },
    ],
    [
      "update_address",
      {
        p_applicant_id: applicantId,
        p_street: "Teststraße",
        p_house_number: "1",
        p_address_addition: null,
        p_postal_code: "68159",
        p_city: "Mannheim",
        p_country: "Deutschland",
        p_contact_phone: "+49 151 00000000",
      },
    ],
  ];
}

describe.skipIf(!hasIsolatedTestEnvironment)("SEC-01 A — applicant function execution grants", () => {
  let pool: Pool;
  let service: SupabaseClient;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const password = `Sec01a-${randomUUID()}-!Aa1`;
  const browserClients: [string, SupabaseClient][] = [];

  beforeAll(async () => {
    pool = createTestDatabasePool();
    service = createTestServiceRoleClient();
    await ensureTestOfficeUser(service, { email: officeEmail, password });
    await ensureTestLohnUser(service, { email: lohnEmail, password });
    browserClients.push(["anonymous", createTestAnonClient()]);
    for (const [label, email] of [["Office account", officeEmail], ["Lohn account", lohnEmail]]) {
      const client = createTestAnonClient();
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw new Error(`sign-in failed: ${error.message}`);
      browserClients.push([label, client]);
    }
  });

  afterAll(async () => {
    await tracker.cleanup(service, pool);
    await deleteTestOfficeUser(service, officeEmail);
    await deleteTestLohnUser(service, lohnEmail);
    await pool.end();
  });

  test("each is one SECURITY DEFINER function executable by service_role and no browser role or PUBLIC", async () => {
    const { rows } = await pool.query(
      `select p.proname as name, p.prosecdef as definer,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
              p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0) as public,
              has_function_privilege('service_role', p.oid, 'execute') as service
         from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any($1)
        order by p.proname`,
      [NAMES],
    );
    expect(rows).toEqual(
      [...NAMES].sort().map((name) => ({ name, definer: true, anon: false, authenticated: false, public: false, service: true })),
    );
  });

  test("anonymous, Office and Lohn requests are refused and change nothing", async () => {
    const email = `sec01a-${randomUUID()}@example.invalid`;
    const { applicantId } = await createSyntheticApplicant(service, { email });
    tracker.track(applicantId);

    for (const [label, client] of browserClients) {
      for (const [name, args] of calls(applicantId, email)) {
        const { data, error } = await client.rpc(name, args);
        expect(error?.code, `${label}: ${name}`).toBe("42501");
        expect(data, `${label}: ${name}`).toBeNull();
      }
    }

    const { rows } = await pool.query(
      "select count(*)::int as tokens from public.applicant_recovery_tokens where applicant_id = $1",
      [applicantId],
    );
    expect(rows[0].tokens).toBe(0);
  });

  test("the application key still reaches all four", async () => {
    const email = `sec01a-${randomUUID()}@example.invalid`;
    const { applicantId } = await createSyntheticApplicant(service, { email });
    tracker.track(applicantId);

    for (const [name, args] of calls(applicantId, email)) {
      if (name === "create_applicant_recovery_token") {
        const { data, error } = await service.rpc(name, args);
        expect(error).toBeNull();
        expect(data?.[0]).toMatchObject({ applicant_id: applicantId, eligible: true });
      } else {
        // An unknown applicant: the function runs and answers with its own "not found".
        const { error } = await service.rpc(name, { ...args, p_applicant_id: randomUUID() });
        expect(error?.code, name).toBe("P0002");
      }
    }
  });

  describe("on a database that carries the production grants (rolled back)", () => {
    let client: PoolClient;

    beforeAll(async () => {
      client = await pool.connect();
    });
    afterAll(() => client.release());

    async function otherPrivileges() {
      const { rows } = await client.query(
        `select 'function ' || p.oid::regprocedure::text as object, coalesce(p.proacl::text, '') as acl
           from pg_proc p where p.pronamespace = 'public'::regnamespace and not (p.proname = any($1))
         union all
         select 'relation ' || c.relname, coalesce(c.relacl::text, '') from pg_class c
          where c.relnamespace = 'public'::regnamespace
         union all
         select 'default ' || d.defaclrole::regrole::text || ' ' || d.defaclobjtype::text, d.defaclacl::text
           from pg_default_acl d
         order by 1`,
        [NAMES],
      );
      return rows;
    }

    async function executable(role: string): Promise<boolean[]> {
      const { rows } = await client.query(
        "select has_function_privilege($1, f::regprocedure, 'execute') as ok from unnest($2::text[]) with ordinality t(f, i) order by i",
        [role, SIGNATURES],
      );
      return rows.map((row) => row.ok as boolean);
    }

    test("the migration closes them, restores the server grant, touches nothing else and can be repeated", async () => {
      await client.query("begin");
      try {
        for (const signature of SIGNATURES) {
          await client.query(`grant execute on function ${signature} to public, anon, authenticated`);
          await client.query(`revoke execute on function ${signature} from service_role`);
        }
        expect(await executable("anon")).toEqual([true, true, true, true]);
        expect(await executable("authenticated")).toEqual([true, true, true, true]);
        const before = await otherPrivileges();

        const migration = readFileSync(MIGRATION, "utf8");
        await client.query(migration);
        await client.query(migration);

        expect(await executable("anon")).toEqual([false, false, false, false]);
        expect(await executable("authenticated")).toEqual([false, false, false, false]);
        expect(await executable("service_role")).toEqual([true, true, true, true]);
        expect(await otherPrivileges()).toEqual(before);

        await client.query("set local role anon");
        await expect(client.query("select public.complete_documents_step($1)", [randomUUID()])).rejects.toMatchObject({
          code: "42501",
        });
      } finally {
        await client.query("rollback");
      }
    });
  });
});
