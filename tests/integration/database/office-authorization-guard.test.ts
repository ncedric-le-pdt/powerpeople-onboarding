import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Pool } from "pg";
import { createTestDatabasePool } from "../../helpers/database";

// Catalog guard for ADM-01. These assertions describe the database AFTER ALL migrations, so a later
// migration that redefines one of these functions from an older body, adds its own inline office_users
// check, leaves an old overload behind or relies on default privileges fails here.
//
// If a change is intentional, update the lists below in the same pull request and say why.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const IN_BRANCH = "internal_office_actor_in_branch";
const IS_ADMIN = "internal_office_actor_is_admin";

/** function -> the calls its body must contain. */
const REQUIRED_CALLS: Record<string, string[]> = {
  authorize_historical_receipt_generation: [IN_BRANCH],
  internal_belehrung_assert_office_scope: [IN_BRANCH],
  internal_information_request_assert_scope: [IN_BRANCH],
  internal_staff_authorize: [IN_BRANCH],
  office_archive_applicant: [IN_BRANCH],
  office_claim_invitation_reminder: [IN_BRANCH],
  office_complete_document_requirement: [IN_BRANCH, IS_ADMIN],
  office_correct_applicant_email: [IN_BRANCH],
  office_correct_zvoove_inbound_email: [IN_BRANCH],
  office_dismiss_zvoove_inbound_candidate: [IN_BRANCH],
  office_get_belehrung_invitation_targets: [IN_BRANCH],
  office_list_belehrung_automatic_exceptions: [IN_BRANCH],
  office_record_applicant_export: [IN_BRANCH],
  office_record_batch_applicant_export: [IN_BRANCH],
  office_reject_applicant_document: [IN_BRANCH],
  office_reject_document_and_request_replacement: [IN_BRANCH],
  office_release_zvoove_inbound_candidate: [IN_BRANCH],
  office_request_zvoove_invitation_resend: [IN_BRANCH],
  office_resolve_retention_review: [IN_BRANCH],
  office_restore_applicant: [IN_BRANCH],
  office_set_applicant_operational_outcome: [IN_BRANCH],
  office_set_document_not_required: [IN_BRANCH, IS_ADMIN],
  office_suppress_applicant_onboarding: [IN_BRANCH],
  office_transition_applicant_workflow: [IN_BRANCH],
  office_verify_applicant_document: [IN_BRANCH],
  zvoove_export_acquire_claim: [IN_BRANCH],
  zvoove_resolve_document_export_by_evidence: [IN_BRANCH],
  zvoove_resolve_receipt_export_by_evidence: [IN_BRANCH],
  // Guarded through another function.
  office_claim_belehrung_invitation: ["internal_belehrung_assert_office_scope"],
  office_correct_belehrung_email: ["internal_belehrung_assert_office_scope"],
  office_record_belehrung_invitation_preview: ["internal_belehrung_assert_office_scope"],
  office_resolve_belehrung_unknown_send: ["internal_belehrung_assert_office_scope"],
  office_claim_information_request_redelivery: ["internal_information_request_assert_scope"],
  office_create_information_request: ["internal_information_request_assert_scope"],
  office_resolve_information_request: ["internal_information_request_assert_scope"],
  staff_get_applicant_edit_state: ["internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch)"],
  staff_get_applicant_section: ["internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch)"],
  staff_list_applicant_changes: ["internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch)"],
  staff_update_applicant_profile: [
    "internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id, p_office_branch)",
    IS_ADMIN,
  ],
};

/**
 * The only functions allowed to read office_users: the helpers, two actor lookups, the two document actions
 * (account lock and audit snapshot) and display-name joins.
 */
const MAY_READ_OFFICE_USERS = [
  "authorize_historical_receipt_generation",
  "internal_office_actor_in_branch",
  "internal_office_actor_is_admin",
  "internal_staff_authorize",
  "office_complete_document_requirement",
  "office_get_applicant_document_reminders",
  "office_get_applicant_export_history",
  "office_get_applicant_information_requests",
  "office_get_belehrung_invitation_state",
  "office_get_zvoove_export_attempt",
  "office_list_archived_applicants",
  "office_list_document_reminder_history",
  "office_list_export_activity",
  "office_list_export_history",
  "office_list_zvoove_invitations",
  "office_set_document_not_required",
];

describe.skipIf(!hasIsolatedTestEnvironment)("Office authorization guard (catalog)", () => {
  let pool: Pool;
  let bodies: Map<string, string[]>;

  beforeAll(async () => {
    pool = createTestDatabasePool();
    const { rows } = await pool.query<{ name: string; body: string }>(
      `select p.proname as name, regexp_replace(p.prosrc, '--[^\\n]*', '', 'g') as body
         from pg_proc p where p.pronamespace = 'public'::regnamespace`,
    );
    bodies = new Map();
    for (const row of rows) bodies.set(row.name, [...(bodies.get(row.name) ?? []), row.body]);
  });

  afterAll(async () => {
    await pool.end();
  });

  test.each(Object.entries(REQUIRED_CALLS))("%s exists once and still performs its role-aware check", (name, calls) => {
    expect(bodies.get(name), `${name}: exactly one signature`).toHaveLength(1);
    for (const call of calls) expect(bodies.get(name)![0]).toContain(call);
  });

  test("the two document resolutions refuse everyone but an Administrator", () => {
    for (const name of ["office_complete_document_requirement", "office_set_document_not_required"]) {
      expect(bodies.get(name)![0]).toMatch(
        /if not public\.internal_office_actor_is_admin\(p_office_user_id\) then\s+raise exception 'administrator required' using errcode = '42501';/,
      );
    }
  });

  test("no other function authorizes by reading office_users itself, and none writes it", () => {
    const readers = [...bodies].filter(([, all]) => all.some((body) => /\boffice_users\b/.test(body))).map(([name]) => name);
    expect(readers.sort()).toEqual(MAY_READ_OFFICE_USERS);
    const writers = [...bodies]
      .filter(([, all]) => all.some((body) => /(insert\s+into|update|delete\s+from)\s+(public\.)?office_users\b/i.test(body)))
      .map(([name]) => name);
    expect(writers).toEqual([]);
  });

  test("the only functions writing the two resolution tables are the Administrator-only ones", () => {
    const writers = (table: string) =>
      [...bodies]
        .filter(([, all]) => all.some((body) => new RegExp(`(insert\\s+into|update|delete\\s+from)\\s+public\\.${table}\\b`, "i").test(body)))
        .map(([name]) => name);
    // Office side: only the Administrator-only functions. Lohn side (20261206090000): one function, which authorizes
    // through the Lohn user's own branch and never through an Office helper (checked below).
    expect(writers("applicant_document_requirement_completions").sort()).toEqual(["lohn_resolve_outstanding_requirement", "office_complete_document_requirement"]);
    expect(writers("applicant_document_requirement_waivers").sort()).toEqual(["lohn_resolve_outstanding_requirement", "office_set_document_not_required"]);
  });

  test("the Lohn resolution function authorizes through lohn_users only and records the actor as 'lohn'", () => {
    const body = bodies.get("lohn_resolve_outstanding_requirement")![0];
    expect(body).toContain("internal_lohn_user_branch(p_lohn_user_id)");
    expect(body).not.toMatch(/office_users|internal_office_actor|p_office_branch/);
    expect(body).toMatch(/'lohn'/);
  });

  test.each([
    ["office_complete_document_requirement", "applicant_document_requirement_completions"],
    ["office_set_document_not_required", "applicant_document_requirement_waivers"],
  ])("%s locks the account and records its role, name and branch with the action", (name, table) => {
    const body = bodies.get(name)![0];
    expect(body).toMatch(/from public\.office_users u where u\.id = p_office_user_id for share;/);
    expect(body).toMatch(
      new RegExp(
        `insert into public\\.${table}\\s+\\(requirement_id, applicant_id, \\w+, actor_role, actor_name, branch\\)\\s+` +
          "select p_requirement_id, p_applicant_id, u\\.id, u\\.role, u\\.full_name, p_office_branch",
      ),
    );
  });

  test("Administrator corrections count as Office activity", () => {
    for (const name of ["internal_office_last_activity", "trg_office_activity_staff_corrections"]) {
      expect(bodies.get(name)![0]).toMatch(/actor_role in \('office', 'admin'\)/);
    }
  });

  test("no browser role can execute any application function", async () => {
    const { rows } = await pool.query<{ name: string }>(
      `select p.proname as name from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname <> 'set_updated_at'
          and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
          and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
    );
    expect(rows).toEqual([]);
  });

  test("the helpers and internal checks are not callable even by the application key", async () => {
    const { rows } = await pool.query<{ name: string }>(
      `select p.proname as name from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname = any($1)
          and has_function_privilege('service_role', p.oid, 'execute')`,
      [[
        IN_BRANCH,
        IS_ADMIN,
        "guard_office_admin_rows",
        "internal_staff_authorize",
        "internal_belehrung_assert_office_scope",
        "internal_information_request_assert_scope",
        "internal_office_last_activity",
        "trg_office_activity_staff_corrections",
      ]],
    );
    expect(rows).toEqual([]);
  });

  test("office_users: exact privileges, owner-only role columns, protecting trigger and policy", async () => {
    const privileges = await pool.query<{ grantee: string; privilege: string; columns: string }>(
      `select r as grantee, p as privilege, string_agg(a.attname, ',' order by a.attname) as columns
         from unnest(array['anon','authenticated','service_role']) r
         cross join unnest(array['SELECT','INSERT','UPDATE']) p
         join pg_attribute a on a.attrelid = 'public.office_users'::regclass and a.attnum > 0 and not a.attisdropped
        where has_column_privilege(r, 'public.office_users', a.attname, p)
        group by r, p order by r, p`,
    );
    expect(privileges.rows).toEqual([
      { grantee: "authenticated", privilege: "SELECT", columns: "branch,full_name,id,role" },
      { grantee: "service_role", privilege: "INSERT", columns: "branch,full_name,id" },
      { grantee: "service_role", privilege: "SELECT", columns: "branch,deactivated_at,full_name,id,role" },
      { grantee: "service_role", privilege: "UPDATE", columns: "branch,full_name,id" },
    ]);

    const tableLevel = await pool.query(
      `select r, p from unnest(array['anon','authenticated','service_role']) r
         cross join unnest(array['DELETE','TRUNCATE','TRIGGER','REFERENCES']) p
        where has_table_privilege(r, 'public.office_users', p)`,
    );
    expect(tableLevel.rows).toEqual([]);

    const trigger = await pool.query(
      `select tgenabled from pg_trigger where tgrelid = 'public.office_users'::regclass and tgname = 'guard_office_admin_rows'`,
    );
    expect(trigger.rows).toEqual([{ tgenabled: "O" }]);

    const policies = await pool.query<{ qual: string; cmd: string }>(
      `select cmd, qual from pg_policies where schemaname = 'public' and tablename = 'office_users'`,
    );
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows[0].cmd).toBe("SELECT");
    expect(policies.rows[0].qual).toContain("deactivated_at IS NULL");
  });

  test("nobody but the owner can write the resolution tables directly", async () => {
    const { rows } = await pool.query(
      `select t, r, p
         from unnest(array['applicant_document_requirement_completions','applicant_document_requirement_waivers']) t
         cross join unnest(array['anon','authenticated','service_role']) r
         cross join unnest(array['INSERT','UPDATE','DELETE','TRUNCATE']) p
        where has_table_privilege(r, 'public.' || t, p)`,
    );
    expect(rows).toEqual([]);
  });
});
