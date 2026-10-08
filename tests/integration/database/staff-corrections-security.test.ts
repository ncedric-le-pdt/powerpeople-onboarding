import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectPermissionDenied } from "../../helpers/rpc";
import {
  countEvents,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  getEditState,
  saveSection,
  staffUpdateParams,
} from "../../helpers/staff-edit-fixtures";
import { STAFF_SECTION_KEYS, STAFF_SECTIONS } from "@/lib/staff-edit/field-registry";
import { COUNTRY_NAMES } from "@/lib/data/country-utils";
import { isValidIban } from "@/lib/utils/iban";
import { isValidTaxId } from "@/lib/utils/tax-id";
import { isValidSocialSecurityNumber } from "@/lib/utils/social-security-number";

// Privileges, immutability and TypeScript/SQL parity of the staff
// Bearbeiten migration (20261022090000_staff_applicant_corrections.sql).

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const PUBLIC_RPCS = [
  "staff_get_applicant_edit_state",
  "staff_get_applicant_section",
  "staff_list_applicant_changes",
  "staff_update_applicant_profile",
];
const INTERNAL_FUNCTIONS = [
  "internal_is_valid_iban",
  "internal_is_valid_tax_id",
  "internal_is_valid_social_security_number",
  "internal_mask_last4",
  "internal_staff_json_text",
  "internal_staff_json_bool",
  "internal_staff_json_int",
  "internal_staff_json_date",
  "internal_staff_section_keys",
  "internal_staff_authorize",
  "internal_staff_edit_block_reason",
  "guard_applicant_change_history_immutable",
];
const TABLES = ["applicant_change_events", "applicant_change_event_fields"];

describe.skipIf(!hasIsolatedTestEnvironment)("Staff Bearbeiten — privileges, immutability, parity", { timeout: 120_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const password = "Test-Password-1!";
  let officeUserId: string;
  let lohnUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password, fullName: "Olga Office" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password, fullName: "Lena Lohn" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await pool.end();
  });

  // ---------------------------------------------------------------------
  // Function privileges
  // ---------------------------------------------------------------------
  describe("function privileges", () => {
    test.each([...PUBLIC_RPCS, ...INTERNAL_FUNCTIONS])("%s: no PUBLIC / anon / authenticated EXECUTE", async (name) => {
      const rows = (
        await pool.query(
          `select p.oid::regprocedure::text as signature,
                  has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                  has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                  coalesce((select bool_or(a.grantee = 0)
                            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                            where a.privilege_type = 'EXECUTE'), false) as public_exec,
                  has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname = $1`,
          [name],
        )
      ).rows;
      expect(rows.length, `${name} exists`).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.anon, `${row.signature} anon`).toBe(false);
        expect(row.authenticated, `${row.signature} authenticated`).toBe(false);
        expect(row.public_exec, `${row.signature} PUBLIC`).toBe(false);
        expect(row.service_role, `${row.signature} service_role`).toBe(PUBLIC_RPCS.includes(name));
      }
    });

    test("anon cannot call the RPCs", async () => {
      const anon = createTestAnonClient();
      const id = randomUUID();
      expectPermissionDenied(
        await anon.rpc("staff_get_applicant_edit_state", { p_actor_user_id: id, p_actor_role: "office", p_applicant_id: id }),
      );
      expectPermissionDenied(
        await anon.rpc("staff_get_applicant_section", {
          p_actor_user_id: id, p_actor_role: "office", p_applicant_id: id, p_section: "address",
        }),
      );
      expectPermissionDenied(
        await anon.rpc("staff_list_applicant_changes", { p_actor_user_id: id, p_actor_role: "office", p_applicant_id: id }),
      );
      expectPermissionDenied(
        await anon.rpc("staff_update_applicant_profile", {
          p_actor_user_id: id, p_actor_role: "office", p_applicant_id: id, p_section: "address",
          p_values: {}, p_expected_version: "2000-01-01T00:00:00Z",
        }),
      );
    });

    test("a signed-in Office or Lohn user cannot call the RPCs directly with their own session", async () => {
      for (const [email, userId, role] of [
        [officeEmail, officeUserId, "office"],
        [lohnEmail, lohnUserId, "lohn"],
      ] as const) {
        const session = createTestAnonClient();
        const { error } = await session.auth.signInWithPassword({ email, password });
        expect(error).toBeNull();
        const id = randomUUID();
        expectPermissionDenied(
          await session.rpc("staff_get_applicant_edit_state", { p_actor_user_id: userId, p_actor_role: role, p_applicant_id: id }),
        );
        expectPermissionDenied(
          await session.rpc("staff_update_applicant_profile", {
            p_actor_user_id: userId, p_actor_role: role, p_applicant_id: id, p_section: "address",
            p_values: {}, p_expected_version: "2000-01-01T00:00:00Z",
          }),
        );
        expectPermissionDenied(
          await session.rpc("staff_list_applicant_changes", { p_actor_user_id: userId, p_actor_role: role, p_applicant_id: id }),
        );
      }
    });

    test("internal helpers are not callable through the API even by the service role", async () => {
      expectPermissionDenied(await client.rpc("internal_is_valid_iban", { p_value: "DE89370400440532013000" }));
      expectPermissionDenied(
        await client.rpc("internal_staff_authorize", {
          p_actor_user_id: officeUserId, p_actor_role: "office", p_applicant_id: randomUUID(),
        }),
      );
    });
  });

  // ---------------------------------------------------------------------
  // Table privileges + immutability
  // ---------------------------------------------------------------------
  describe("history tables", () => {
    test.each(TABLES)("%s: nobody but SELECT-columns for service_role", async (table) => {
      for (const role of ["anon", "authenticated", "service_role"]) {
        for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
          const result = await pool.query("select has_table_privilege($1, $2, $3) as allowed", [role, `public.${table}`, privilege]);
          expect(result.rows[0].allowed, `${role} ${privilege} ${table}`).toBe(false);
        }
      }
      for (const role of ["anon", "authenticated"]) {
        const result = await pool.query("select has_any_column_privilege($1, $2, 'SELECT') as allowed", [role, `public.${table}`]);
        expect(result.rows[0].allowed, `${role} SELECT ${table}`).toBe(false);
      }
      const serviceTableSelect = await pool.query("select has_table_privilege('service_role', $1, 'SELECT') as allowed", [`public.${table}`]);
      expect(serviceTableSelect.rows[0].allowed).toBe(false);
      const serviceColumns = await pool.query("select has_any_column_privilege('service_role', $1, 'SELECT') as allowed", [`public.${table}`]);
      expect(serviceColumns.rows[0].allowed).toBe(true);
      const publicGrants = await pool.query(
        `select count(*)::int as n from information_schema.role_table_grants
         where table_schema = 'public' and table_name = $1 and grantee = 'PUBLIC'`,
        [table],
      );
      expect(publicGrants.rows[0].n).toBe(0);
    });

    test("anon and authenticated clients cannot read, and service_role cannot write the history tables", async () => {
      const anon = createTestAnonClient();
      for (const table of TABLES) {
        expectPermissionDenied(await anon.from(table).select("id").limit(1));
        expectPermissionDenied(
          await client.from(table).insert(
            table === "applicant_change_events"
              ? { applicant_id: randomUUID(), actor_user_id: randomUUID(), actor_role: "office", actor_name: "x" }
              : { event_id: randomUUID(), ordinal: 1, field_key: "street" },
          ),
        );
        expectPermissionDenied(
          await client
            .from(table)
            .update(table === "applicant_change_events" ? { actor_name: "x" } : { field_key: "street" })
            .eq("id", randomUUID()),
        );
        expectPermissionDenied(await client.from(table).delete().eq("id", randomUUID()));
      }
      const session = createTestAnonClient();
      await session.auth.signInWithPassword({ email: officeEmail, password });
      for (const table of TABLES) {
        expectPermissionDenied(await session.from(table).select("id").limit(1));
      }
    });

    test("service_role can read the non-sensitive history columns it needs", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await saveSection(client, { userId: officeUserId, role: "office" }, id, "address", { street: "Lesbar" }, pool);
      const events = await client.from("applicant_change_events").select("id, applicant_id, actor_role").eq("applicant_id", id);
      expect(events.error).toBeNull();
      expect(events.data).toHaveLength(1);
    });

    test("UPDATE, DELETE and TRUNCATE are refused even for the table owner", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await saveSection(client, { userId: officeUserId, role: "office" }, id, "address", { street: "Unveränderlich", city: "Mainz" }, pool);
      await expect(pool.query("update public.applicant_change_events set actor_name = 'x' where applicant_id = $1", [id])).rejects.toThrow(/immutable/);
      await expect(pool.query("update public.applicant_change_events set created_at = now() where applicant_id = $1", [id])).rejects.toThrow(/immutable/);
      await expect(pool.query("delete from public.applicant_change_events where applicant_id = $1", [id])).rejects.toThrow(/immutable/);
      await expect(
        pool.query("update public.applicant_change_event_fields set new_value = '\"x\"'::jsonb where event_id in (select id from public.applicant_change_events where applicant_id = $1)", [id]),
      ).rejects.toThrow(/immutable/);
      await expect(
        pool.query("delete from public.applicant_change_event_fields where event_id in (select id from public.applicant_change_events where applicant_id = $1)", [id]),
      ).rejects.toThrow(/immutable/);
      await expect(pool.query("truncate public.applicant_change_events cascade")).rejects.toThrow(/immutable/);
      await expect(pool.query("truncate public.applicant_change_event_fields")).rejects.toThrow(/immutable/);
      expect(await countEvents(pool, id)).toBe(1);
      const fields = await pool.query(
        "select count(*)::int as n from public.applicant_change_event_fields where event_id in (select id from public.applicant_change_events where applicant_id = $1)",
        [id],
      );
      expect(fields.rows[0].n).toBe(2);
    });

    test("deleting the whole applicant (authorized erasure) removes its history with it", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await saveSection(client, { userId: officeUserId, role: "office" }, id, "address", { street: "Mit Bewerber gelöscht" }, pool);
      expect(await countEvents(pool, id)).toBe(1);
      await pool.query("delete from public.applicants where id = $1", [id]);
      expect(await countEvents(pool, id)).toBe(0);
      const orphans = await pool.query(
        "select count(*)::int as n from public.applicant_change_event_fields f where not exists (select 1 from public.applicant_change_events e where e.id = f.event_id)",
      );
      expect(orphans.rows[0].n).toBe(0);
    });

    test("an event cannot be written outside the function: the table constraints hold for the owner too", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await expect(
        pool.query("insert into public.applicant_change_events (applicant_id, actor_user_id, actor_role, actor_name) values ($1, $2, 'admin', 'x')", [id, officeUserId]),
      ).rejects.toThrow();
      await expect(
        pool.query("insert into public.applicant_change_events (applicant_id, actor_user_id, actor_role, actor_name) values ($1, $2, 'office', '  ')", [id, officeUserId]),
      ).rejects.toThrow();
    });
  });

  // ---------------------------------------------------------------------
  // Handover is evaluated by the database, not by a stale caller
  // ---------------------------------------------------------------------
  describe("stale callers", () => {
    test("a stale Office save after a successful finalize is refused authoritatively", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const state = await getEditState(client, officeUserId, "office", id);
      const stale = await currentSectionValues(pool, id, "address");
      await exportApplicant(client, id, officeUserId);
      const result = await client.rpc(
        "staff_update_applicant_profile",
        staffUpdateParams({
          actorUserId: officeUserId, role: "office", applicantId: id, section: "address",
          values: { ...stale, street: "Zu spät" }, version: state.version,
        }),
      );
      expect((result.data as Array<{ outcome: string; block_reason: string }>)[0]).toMatchObject({
        outcome: "blocked",
        block_reason: "exported_locked",
      });
      expect((await currentSectionValues(pool, id, "address")).street).toBe("Musterstraße");
      expect(await countEvents(pool, id)).toBe(0);
    });
  });

  // ---------------------------------------------------------------------
  // TypeScript / SQL parity
  // ---------------------------------------------------------------------
  describe("parity", () => {
    test("the TypeScript section registry equals the database allow-list", async () => {
      for (const section of STAFF_SECTIONS) {
        const result = await pool.query("select public.internal_staff_section_keys($1) as keys", [section]);
        expect(result.rows[0].keys, section).toEqual([...STAFF_SECTION_KEYS[section]]);
      }
      const unknown = await pool.query("select public.internal_staff_section_keys('applicants') as keys");
      expect(unknown.rows[0].keys).toBeNull();
    });

    test("no excluded column appears in any section", () => {
      const all = STAFF_SECTIONS.flatMap((s) => STAFF_SECTION_KEYS[s]);
      for (const excluded of [
        "nationality", "is_eu_citizen", "branch", "email", "phone", "status", "current_step", "last_activity_at",
        "first_activity_at", "submitted_at", "completed_at", "created_at", "updated_at", "applicant_id",
        "resume_token_hash", "resume_token_id", "information_correct", "privacy_notice_acknowledged",
        "privacy_notice_version", "document_authenticity_confirmed", "declarations_confirmed_at",
        "preferred_employment_type", "weekly_hours", "employment_priority", "short_term_employment_year",
      ]) {
        expect(all, excluded).not.toContain(excluded);
      }
    });

    test.each([
      ["DE89370400440532013000", true],
      ["DE02120300000000202051", true],
      ["GB82WEST12345698765432", true],
      ["DE89370400440532013001", false],
      ["DE8937040044053201300", false],
      ["de89370400440532013000", false],
      ["DE89 3704 0044 0532 0130 00", false],
      ["", false],
      ["12345678901234567890123456789012345", false],
    ])("IBAN %s -> %s in both implementations", async (value, expected) => {
      expect(isValidIban(value)).toBe(expected);
      const result = await pool.query("select public.internal_is_valid_iban($1) as ok", [value]);
      expect(result.rows[0].ok).toBe(expected);
    });

    test.each([
      ["86095742719", true],
      ["47036892816", true],
      ["12345678901", false],
      ["8609574271", false],
      ["8609574271a", false],
      ["", false],
    ])("Steuer-ID %s -> %s in both implementations", async (value, expected) => {
      expect(isValidTaxId(value)).toBe(expected);
      const result = await pool.query("select public.internal_is_valid_tax_id($1) as ok", [value]);
      expect(result.rows[0].ok).toBe(expected);
    });

    test.each([
      ["15070649C103", true],
      ["15070649C104", false],
      ["15070649c103", false],
      ["1507064C1030", false],
      ["", false],
    ])("SSN %s -> %s in both implementations", async (value, expected) => {
      expect(isValidSocialSecurityNumber(value)).toBe(expected);
      const result = await pool.query("select public.internal_is_valid_social_security_number($1) as ok", [value]);
      expect(result.rows[0].ok).toBe(expected);
    });

    test("every country the TypeScript option list offers is accepted by the database membership check", async () => {
      const unknownToSql: string[] = [];
      for (const name of COUNTRY_NAMES) {
        const result = await pool.query("select public.derive_is_eu_citizen_from_nationality($1) is not null as ok", [name]);
        if (!result.rows[0].ok) unknownToSql.push(name);
      }
      expect(unknownToSql).toEqual([]);
    });

    test.each([
      ["Anaïs", true],
      ["O'Brien", true],
      ["O’Brien", true],
      ["Müller-Lüdenscheid", true],
      ["Nguyễn", true],
      ["Jean Luc", true],
      ["Max1", false],
      ["Max<script>", false],
      ["Max@Muster", false],
      ["Max;DROP", false],
      ["Max\nMuster", false],
    ])("name %j -> accepted %s (SQL never accepts less than TypeScript, never accepts obvious injection)", async (value, expected) => {
      const id = await createSubmittedApplicant(client, tracker);
      const state = await getEditState(client, officeUserId, "office", id);
      const current = await currentSectionValues(pool, id, "personal");
      const result = await client.rpc(
        "staff_update_applicant_profile",
        staffUpdateParams({
          actorUserId: officeUserId, role: "office", applicantId: id, section: "personal",
          values: { ...current, first_name: value }, version: state.version,
        }),
      );
      expect(result.error === null, value).toBe(expected);
    });
  });
});
