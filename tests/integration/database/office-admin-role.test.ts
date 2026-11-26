import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  uploadDocumentOfTypeForTest,
} from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser, setOfficeUserActive } from "../../helpers/admin-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { currentSectionValues, getEditState } from "../../helpers/staff-edit-fixtures";
import { checkOfficeAuthorization } from "@/lib/office/authorization";
import { BRANCH_VALUES, type Branch } from "@/lib/data/branches";

// ADM-01 behaviour (20261129090000_office_admin_role.sql): the Administrator role, its restriction to one
// selected branch per call, the Administrator-only document resolutions, deactivation, and what an ordinary
// Office account and the application key can no longer do.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const PASSWORD = "Test-Password-1!";
const DOC_TYPE = "infection_protection_instruction";

describe.skipIf(!hasIsolatedTestEnvironment)("Administrator role", () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const hannoverEmail = generateSyntheticOfficeEmail();
  const adminEmail = generateSyntheticOfficeEmail();
  let officeId: string;
  let hannoverId: string;
  let adminId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    officeId = (await ensureTestOfficeUser(client, { email: officeEmail, password: PASSWORD, branch: "Mannheim" })).userId;
    hannoverId = (await ensureTestOfficeUser(client, { email: hannoverEmail, password: PASSWORD, branch: "Hannover" })).userId;
    adminId = (await ensureTestAdminUser(client, pool, { email: adminEmail, password: PASSWORD, fullName: "Ada Admin" })).userId;
  });

  afterEach(async () => {
    await setOfficeUserActive(pool, adminId, true);
    await setOfficeUserActive(pool, officeId, true);
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    for (const email of [officeEmail, hannoverEmail, adminEmail]) await deleteTestOfficeUser(client, email);
    await pool.end();
  });

  async function submittedApplicant(branch: Branch = "Mannheim") {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    const documentId = await uploadDocumentOfTypeForTest(client, applicantId, DOC_TYPE, tracker);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
    await pool.query("update public.applicant_profiles set branch = $2 where applicant_id = $1", [applicantId, branch]);
    const missing: string[] = [];
    for (const type of ["school_certificate", "university_enrollment_certificate"]) {
      const { rows } = await pool.query(
        `insert into public.applicant_document_requirements (applicant_id, document_type, is_required)
         values ($1, $2, true)
         on conflict (applicant_id, document_type) do update set is_required = true
         returning id`,
        [applicantId, type],
      );
      missing.push(rows[0].id as string);
    }
    // Requested by Office and not received: both are outstanding Nachreichungen.
    await pool.query(
      `insert into public.applicant_document_reminders
         (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
       values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid',
               array['school_certificate','university_enrollment_certificate'], now())`,
      [applicantId],
    );
    return { applicantId, documentId, missing };
  }

  const complete = (applicantId: string, requirementId: string, userId: string, branch: Branch) =>
    client.rpc("office_complete_document_requirement", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });
  const waive = (applicantId: string, requirementId: string, userId: string, branch: Branch) =>
    client.rpc("office_set_document_not_required", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });

  async function resolutions(applicantId: string) {
    const { rows } = await pool.query(
      `select (select count(*)::int from public.applicant_document_requirement_completions where applicant_id = $1) as completions,
              (select count(*)::int from public.applicant_document_requirement_waivers where applicant_id = $1) as waivers`,
      [applicantId],
    );
    return rows[0] as { completions: number; waivers: number };
  }

  async function signedIn(email: string) {
    const session = createTestAnonClient();
    const { data, error } = await session.auth.signInWithPassword({ email, password: PASSWORD });
    if (error || !data.user) throw new Error(`test sign-in failed: ${error?.message}`);
    return { session, userId: data.user.id };
  }

  describe("accounts", () => {
    test("an account created the ordinary way is an Office account with its branch", async () => {
      const { rows } = await pool.query("select role, branch, deactivated_at from public.office_users where id = $1", [officeId]);
      expect(rows).toEqual([{ role: "office", branch: "Mannheim", deactivated_at: null }]);
    });

    test("an Office account needs a branch and an Administrator must not have one", async () => {
      await expect(pool.query("update public.office_users set branch = null where id = $1", [officeId])).rejects.toMatchObject({ code: "23514" });
      await expect(pool.query("update public.office_users set branch = 'Berlin' where id = $1", [adminId])).rejects.toMatchObject({ code: "23514" });
      await expect(pool.query("update public.office_users set role = 'root' where id = $1", [officeId])).rejects.toMatchObject({ code: "23514" });
    });

    test("several Administrator accounts can exist", async () => {
      const email = generateSyntheticOfficeEmail();
      await ensureTestAdminUser(client, pool, { email, password: PASSWORD });
      const { rows } = await pool.query("select count(*)::int as n from public.office_users where role = 'admin' and id <> $1", [adminId]);
      expect(rows[0].n).toBeGreaterThanOrEqual(1);
      await deleteTestOfficeUser(client, email);
    });

    test("the application key cannot assign roles or deactivation, nor create, change, move or delete an Administrator", async () => {
      expectPermissionDenied(await client.from("office_users").update({ role: "admin" }).eq("id", officeId));
      expectPermissionDenied(await client.from("office_users").update({ deactivated_at: new Date().toISOString() }).eq("id", officeId));
      expectPermissionDenied(await client.from("office_users").insert({ id: randomUUID(), full_name: "x", role: "admin" }));
      // Column privileges allow these statements; the trigger refuses them for Administrator rows.
      expectPermissionDenied(await client.from("office_users").update({ full_name: "Mallory" }).eq("id", adminId));
      expectPermissionDenied(await client.from("office_users").update({ id: officeId }).eq("id", adminId));
      expectPermissionDenied(await client.from("office_users").delete().eq("id", adminId));
      const { rows } = await pool.query("select full_name, role from public.office_users where id = $1", [adminId]);
      expect(rows).toEqual([{ full_name: "Ada Admin", role: "admin" }]);
    });

    test("deleting the Auth user still removes its Administrator row", async () => {
      const email = generateSyntheticOfficeEmail();
      const { userId } = await ensureTestAdminUser(client, pool, { email, password: PASSWORD });
      await deleteTestOfficeUser(client, email);
      const { rows } = await pool.query("select 1 from public.office_users where id = $1", [userId]);
      expect(rows).toEqual([]);
    });
  });

  describe("Administrator-only document resolutions", () => {
    test("an Office user of the applicant's branch is rejected for both, and nothing is written", async () => {
      const { applicantId, missing } = await submittedApplicant();
      expectRpcError(await complete(applicantId, missing[0], officeId, "Mannheim"), "42501");
      expectRpcError(await waive(applicantId, missing[1], officeId, "Mannheim"), "42501");
      expect(await resolutions(applicantId)).toEqual({ completions: 0, waivers: 0 });
    });

    test("an unknown actor and another branch's Office user get not-found", async () => {
      const { applicantId, missing } = await submittedApplicant();
      expectRpcError(await complete(applicantId, missing[0], randomUUID(), "Mannheim"), "P0002");
      expectRpcError(await waive(applicantId, missing[0], hannoverId, "Mannheim"), "P0002");
      // Naming their own branch does not help: an Office account is refused before the record is looked at.
      expectRpcError(await waive(applicantId, missing[0], hannoverId, "Hannover"), "42501");
      expect(await resolutions(applicantId)).toEqual({ completions: 0, waivers: 0 });
    });

    test.each(BRANCH_VALUES)("an Administrator resolves both in the selected branch %s", async (branch) => {
      const { applicantId, missing } = await submittedApplicant(branch);
      expect(expectRpcSuccess(await complete(applicantId, missing[0], adminId, branch))).toEqual([{ outcome: "completed" }]);
      expect(expectRpcSuccess(await waive(applicantId, missing[1], adminId, branch))).toEqual([{ outcome: "marked" }]);
      const { rows } = await pool.query(
        `select completed_by as actor from public.applicant_document_requirement_completions where applicant_id = $1
         union all select waived_by from public.applicant_document_requirement_waivers where applicant_id = $1`,
        [applicantId],
      );
      expect(rows).toEqual([{ actor: adminId }, { actor: adminId }]);
    });

    test("a browser session, Administrator included, cannot call either function directly", async () => {
      const { applicantId, missing } = await submittedApplicant();
      for (const email of [officeEmail, adminEmail]) {
        const { session, userId } = await signedIn(email);
        for (const name of ["office_complete_document_requirement", "office_set_document_not_required"]) {
          expectPermissionDenied(
            await session.rpc(name, {
              p_applicant_id: applicantId,
              p_requirement_id: missing[0],
              p_office_user_id: userId,
              p_office_branch: "Mannheim",
            }),
          );
        }
        expectPermissionDenied(await session.from("office_users").update({ role: "admin" }).eq("id", userId));
      }
      expect(await resolutions(applicantId)).toEqual({ completions: 0, waivers: 0 });
    });
  });

  describe("attribution of the two document actions", () => {
    const attribution = async (applicantId: string) =>
      (
        await pool.query(
          `select 'completed' as action, completed_by as actor, actor_role, actor_name, branch::text as branch,
                  completed_at >= now() - interval '1 minute' as recent
             from public.applicant_document_requirement_completions where applicant_id = $1
           union all
           select 'not_required', waived_by, actor_role, actor_name, branch::text, waived_at >= now() - interval '1 minute'
             from public.applicant_document_requirement_waivers where applicant_id = $1
           order by action`,
          [applicantId],
        )
      ).rows;

    const recorded = (name: string, branch: Branch) =>
      ["completed", "not_required"].map((action) => ({
        action,
        actor: adminId,
        actor_role: "admin",
        actor_name: name,
        branch,
        recent: true,
      }));

    test.each(["Mannheim", "Berlin"] as const)("records the Administrator, name, role, time and branch %s", async (branch) => {
      const { applicantId, missing } = await submittedApplicant(branch);
      expectRpcSuccess(await complete(applicantId, missing[0], adminId, branch));
      expectRpcSuccess(await waive(applicantId, missing[1], adminId, branch));
      expect(await attribution(applicantId)).toEqual(recorded("Ada Admin", branch));
    });

    test("the name is a snapshot: renaming or deactivating the account changes nothing, and a repeat adds nothing", async () => {
      const { applicantId, missing } = await submittedApplicant();
      expectRpcSuccess(await complete(applicantId, missing[0], adminId, "Mannheim"));
      expectRpcSuccess(await waive(applicantId, missing[1], adminId, "Mannheim"));

      await pool.query("update public.office_users set full_name = 'Renamed Later' where id = $1", [adminId]);
      try {
        expect(expectRpcSuccess(await waive(applicantId, missing[1], adminId, "Mannheim"))).toEqual([
          { outcome: "already_marked" },
        ]);
        await setOfficeUserActive(pool, adminId, false);
        expect(await attribution(applicantId)).toEqual(recorded("Ada Admin", "Mannheim"));
      } finally {
        await pool.query("update public.office_users set full_name = 'Ada Admin' where id = $1", [adminId]);
      }
    });

    test("deleting the account keeps role, name and branch; only the account reference is cleared", async () => {
      const email = generateSyntheticOfficeEmail();
      const temporary = await ensureTestAdminUser(client, pool, { email, password: PASSWORD, fullName: "Temp Admin" });
      const { applicantId, missing } = await submittedApplicant();
      expectRpcSuccess(await complete(applicantId, missing[0], temporary.userId, "Mannheim"));
      await deleteTestOfficeUser(client, email);
      expect(await attribution(applicantId)).toMatchObject([
        { actor: null, actor_role: "admin", actor_name: "Temp Admin", branch: "Mannheim" },
      ]);
    });

    test("attribution is deleted with the applicant, as before", async () => {
      const { applicantId, missing } = await submittedApplicant();
      expectRpcSuccess(await complete(applicantId, missing[0], adminId, "Mannheim"));
      await pool.query("delete from public.applicants where id = $1", [applicantId]);
      expect(await attribution(applicantId)).toEqual([]);
    });

    test("historical rows stay without attribution and partial attribution is refused", async () => {
      const { applicantId, missing } = await submittedApplicant();
      await pool.query(
        "insert into public.applicant_document_requirement_completions (requirement_id, applicant_id, completed_by) values ($1, $2, $3)",
        [missing[0], applicantId, officeId],
      );
      expect(await attribution(applicantId)).toMatchObject([{ actor: officeId, actor_role: null, actor_name: null, branch: null }]);
      for (const partial of [
        "('admin', null, 'Mannheim')",
        "(null, 'x', null)",
        "('admin', '  ', 'Mannheim')",
        "('lohn', 'x', 'Mannheim')",
        "('admin', 'x', null)",
      ]) {
        await expect(
          pool.query(
            `insert into public.applicant_document_requirement_waivers
               (requirement_id, applicant_id, actor_role, actor_name, branch)
             select $1, $2, v.* from (values ${partial}) as v(a, b, c)`
              .replace("v.*", "v.a, v.b, v.c::public.branch_enum"),
            [missing[1], applicantId],
          ),
          partial,
        ).rejects.toMatchObject({ code: "23514" });
      }
    });

    test("no browser session can read the attribution, and the application key cannot write it", async () => {
      const { applicantId, missing } = await submittedApplicant();
      expectRpcSuccess(await waive(applicantId, missing[1], adminId, "Mannheim"));
      const { session } = await signedIn(adminEmail);
      for (const table of ["applicant_document_requirement_completions", "applicant_document_requirement_waivers"]) {
        expectPermissionDenied(await session.from(table).select("actor_name"));
        expectPermissionDenied(await client.from(table).update({ actor_name: "Mallory" }).eq("applicant_id", applicantId));
      }
    });

    test.each([
      ["office_complete_document_requirement", 0],
      ["office_set_document_not_required", 1],
    ] as const)("%s waits for a deactivation in progress and then writes nothing", async (name, index) => {
      const { applicantId, missing } = await submittedApplicant();
      const deactivation = await pool.connect();
      try {
        await deactivation.query("begin");
        await deactivation.query("update public.office_users set deactivated_at = now() where id = $1", [adminId]);

        let settled = false;
        const pending = Promise.resolve(
          client.rpc(name, {
            p_applicant_id: applicantId,
            p_requirement_id: missing[index],
            p_office_user_id: adminId,
            p_office_branch: "Mannheim",
          }),
        ).then((result) => {
          settled = true;
          return result;
        });
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(settled, "the action waits for the uncommitted deactivation").toBe(false);

        await deactivation.query("commit");
        expectRpcError(await pending, "P0002");
      } finally {
        await deactivation.query("rollback");
        deactivation.release();
      }
      expect(await resolutions(applicantId)).toEqual({ completions: 0, waivers: 0 });
    });
  });

  /** Mutations an Administrator performs in a selected branch, each against an applicant of another branch. */
  function mutations(applicantId: string, documentId: string, requirementId: string, userId: string, branch: Branch) {
    const base = { p_applicant_id: applicantId, p_office_branch: branch };
    const actor = { ...base, p_office_user_id: userId };
    return [
      ["office_complete_document_requirement", { ...actor, p_requirement_id: requirementId }],
      ["office_set_document_not_required", { ...actor, p_requirement_id: requirementId }],
      ["office_verify_applicant_document", { ...actor, p_document_id: documentId }],
      ["office_reject_applicant_document", { ...actor, p_document_id: documentId, p_rejection_reason: "x" }],
      ["office_reject_document_and_request_replacement", { ...actor, p_document_id: documentId, p_rejection_reason: "x" }],
      ["office_transition_applicant_workflow", { ...actor, p_target_status: "export_ready" }],
      ["office_record_applicant_export", { ...actor, p_generated_filename: "x.zip" }],
      [
        "office_record_batch_applicant_export",
        { p_applicant_ids: [applicantId], p_office_user_id: userId, p_generated_filename: "x.zip", p_office_branch: branch },
      ],
      ["zvoove_export_acquire_claim", { ...actor, p_scope: "full" }],
      ["office_archive_applicant", { ...actor, p_reason: "x" }],
      ["office_restore_applicant", actor],
      ["office_resolve_retention_review", { ...actor, p_note: "x" }],
      ["office_set_applicant_operational_outcome", { ...actor, p_outcome: "manuell_erledigt", p_reason: null }],
      ["office_suppress_applicant_onboarding", actor],
    ] as const;
  }

  /**
   * These two have no Office UI and their service_role grant is due to be removed. Called as the database
   * owner, their role and branch checks are tested whether or not that grant still exists.
   */
  async function errorCode(name: string, args: Record<string, unknown>): Promise<string | undefined> {
    if (name !== "office_restore_applicant" && name !== "office_resolve_retention_review") {
      return (await client.rpc(name, args)).error?.code;
    }
    const keys = Object.keys(args);
    const named = keys.map((key, index) => key + " => $" + (index + 1)).join(", ");
    try {
      await pool.query(
        "select * from public." + name + "(" + named + ")",
        keys.map((key) => args[key]),
      );
      return undefined;
    } catch (error) {
      return (error as { code?: string }).code;
    }
  }

  async function footprint(applicantId: string) {
    const { rows } = await pool.query(
      `select (select status from public.applicants where id = $1) as applicant,
              (select status from public.applicant_office_workflow where applicant_id = $1) as workflow,
              (select string_agg(status::text, ',' order by id) from public.applicant_documents where applicant_id = $1) as documents,
              (select count(*)::int from public.applicant_export_history where applicant_id = $1) as exports,
              (select count(*)::int from public.applicant_archives where applicant_id = $1) as archives,
              (select count(*)::int from public.applicant_operational_outcomes where applicant_id = $1) as outcomes,
              (select count(*)::int from public.applicant_onboarding_suppressions where applicant_id = $1) as suppressions`,
      [applicantId],
    );
    return { ...rows[0], ...(await resolutions(applicantId)) };
  }

  describe("one selected branch per call", () => {
    test("with Hannover selected, no mutation touches a Mannheim applicant", async () => {
      const { applicantId, documentId, missing } = await submittedApplicant("Mannheim");
      const before = await footprint(applicantId);
      for (const [name, args] of mutations(applicantId, documentId, missing[0], adminId, "Hannover")) {
        expect(await errorCode(name, args), name).toBe("P0002");
      }
      expect(await footprint(applicantId)).toEqual(before);
    });

    test("the same Administrator may act once the record's branch is selected", async () => {
      const { applicantId, documentId } = await submittedApplicant("Hannover");
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: adminId,
          p_office_branch: "Hannover",
        }),
      );
    });

    test("a null branch is never 'all branches'", async () => {
      const { rows } = await pool.query("select public.internal_office_actor_in_branch($1, null) as allowed", [adminId]);
      expect(rows[0].allowed).toBe(false);
    });
  });

  describe("acting account", () => {
    test("a non-Office actor can no longer verify a document merely by naming its branch", async () => {
      const { applicantId, documentId } = await submittedApplicant();
      expectRpcError(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: randomUUID(),
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("the ordinary Office user keeps the unrelated actions", async () => {
      const { applicantId, documentId } = await submittedApplicant();
      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeId,
          p_office_branch: "Mannheim",
        }),
      );
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId,
          p_target_status: "export_ready",
          p_office_user_id: officeId,
          p_office_branch: "Mannheim",
        }),
      );
      expectRpcSuccess(
        await client.rpc("office_set_applicant_operational_outcome", {
          p_applicant_id: applicantId,
          p_outcome: "manuell_erledigt",
          p_reason: null,
          p_office_user_id: officeId,
          p_office_branch: "Mannheim",
        }),
      );
    });
  });

  describe("deactivation", () => {
    test("a deactivated Administrator is refused every privileged call although the session token is still valid", async () => {
      const { applicantId, documentId, missing } = await submittedApplicant();
      const { session, userId } = await signedIn(adminEmail);
      expect((await checkOfficeAuthorization(session, userId)).status).toBe("authorized");

      await setOfficeUserActive(pool, adminId, false);

      // Ordinary expiry: the token itself is still accepted by Auth...
      expect((await session.auth.getUser()).error).toBeNull();
      // ...but it no longer reaches an account, in this or the previous application version.
      expect(await checkOfficeAuthorization(session, userId)).toEqual({ status: "unauthorized" });
      const previousAppQuery = await session.from("office_users").select("id, full_name, branch").eq("id", userId).maybeSingle();
      expect(previousAppQuery.error).toBeNull();
      expect(previousAppQuery.data).toBeNull();

      const before = await footprint(applicantId);
      for (const [name, args] of mutations(applicantId, documentId, missing[0], adminId, "Mannheim")) {
        expect(await errorCode(name, args), name).toBe("P0002");
      }
      expect(await footprint(applicantId)).toEqual(before);

      const state = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: adminId,
        p_actor_role: "office",
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
      });
      expect(state.error?.code).toBe("42501");
    });

    test("a deactivated Administrator cannot sign in to the portal; reactivation restores access", async () => {
      await setOfficeUserActive(pool, adminId, false);
      const refused = await signedIn(adminEmail);
      expect(await checkOfficeAuthorization(refused.session, refused.userId)).toEqual({ status: "unauthorized" });

      await setOfficeUserActive(pool, adminId, true);
      const restored = await signedIn(adminEmail);
      expect(await checkOfficeAuthorization(restored.session, restored.userId)).toMatchObject({ status: "authorized", role: "admin" });
    });

    test("deactivating an Office account refuses it in the database too", async () => {
      const { applicantId, documentId } = await submittedApplicant();
      await setOfficeUserActive(pool, officeId, false);
      expectRpcError(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("the previous application's account query still works for an ordinary Office user", async () => {
      const { session, userId } = await signedIn(officeEmail);
      const result = await session.from("office_users").select("id, full_name, branch").eq("id", userId).maybeSingle();
      expect(result.error).toBeNull();
      expect(result.data).toMatchObject({ id: officeId, branch: "Mannheim" });
    });
  });

  describe("separately approved restore of the previous permission model", () => {
    test("returns both actions to the branch's Office users and keeps deactivation and branch checks", async () => {
      const { applicantId, missing } = await submittedApplicant("Mannheim");
      const script = readFileSync("docs/adm-01/restore-office-document-actions.sql", "utf8");
      const connection = await pool.connect();
      // Applied inside a transaction that is always rolled back: the database under test keeps M1.
      const attempt = async (name: string, requirementId: string, userId: string, branch: Branch) => {
        await connection.query("savepoint attempt");
        try {
          const { rows } = await connection.query(`select outcome from public.${name}($1, $2, $3, $4)`, [
            applicantId,
            requirementId,
            userId,
            branch,
          ]);
          return rows[0].outcome as string;
        } catch (error) {
          await connection.query("rollback to savepoint attempt");
          return (error as { code: string }).code;
        }
      };
      try {
        await connection.query("begin");
        await connection.query(script);
        expect(await attempt("office_set_document_not_required", missing[1], hannoverId, "Mannheim")).toBe("P0002");
        expect(await attempt("office_complete_document_requirement", missing[0], officeId, "Mannheim")).toBe("completed");
        expect(await attempt("office_set_document_not_required", missing[1], officeId, "Mannheim")).toBe("marked");
        await connection.query("update public.office_users set deactivated_at = now() where id = $1", [officeId]);
        expect(await attempt("office_set_document_not_required", missing[1], officeId, "Mannheim")).toBe("P0002");
      } finally {
        await connection.query("rollback");
        connection.release();
      }
      expectRpcError(await waive(applicantId, missing[1], officeId, "Mannheim"), "42501");
    });
  });

  describe("staff Bearbeiten and historical receipts", () => {
    const editState = (applicantId: string, userId: string, branch?: Branch) =>
      client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: userId,
        p_actor_role: "office",
        p_applicant_id: applicantId,
        ...(branch ? { p_office_branch: branch } : {}),
      });

    test("an Administrator must name the selected branch, and it must be the applicant's", async () => {
      const { applicantId } = await submittedApplicant("Mannheim");
      expectRpcError(await editState(applicantId, adminId), "42501");
      expectRpcError(await editState(applicantId, adminId, "Berlin"), "P0002");
      expectRpcSuccess(await editState(applicantId, adminId, "Mannheim"));
    });

    test("an Office user works as before without the parameter and cannot widen with it", async () => {
      const { applicantId } = await submittedApplicant("Mannheim");
      expectRpcSuccess(await editState(applicantId, officeId));
      expectRpcSuccess(await editState(applicantId, officeId, "Mannheim"));
      expectRpcError(await editState(applicantId, officeId, "Berlin"), "P0002");
      expectRpcError(await editState(applicantId, hannoverId, "Mannheim"), "P0002");
    });

    test("an Administrator's correction is recorded as Administrator and counts as Office activity", async () => {
      const { applicantId } = await submittedApplicant("Mannheim");
      const state = await getEditState(client, officeId, "office", applicantId);
      const values = await currentSectionValues(pool, applicantId, "address");
      const save = (branch: Branch) =>
        client.rpc("staff_update_applicant_profile", {
          p_actor_user_id: adminId,
          p_actor_role: "office",
          p_applicant_id: applicantId,
          p_section: "address",
          p_values: { ...values, street: "Adminweg" },
          p_expected_version: state.version,
          p_office_branch: branch,
        });

      expectRpcError(await save("Berlin"), "P0002");
      expect(expectRpcSuccess(await save("Mannheim"))).toMatchObject([{ outcome: "saved" }]);

      const { rows } = await pool.query(
        "select actor_user_id, actor_role, actor_name from public.applicant_change_events where applicant_id = $1",
        [applicantId],
      );
      expect(rows).toEqual([{ actor_user_id: adminId, actor_role: "admin", actor_name: "Ada Admin" }]);
      const activity = await pool.query(
        `select count(*)::int as n from public.applicant_office_activity_events
          where applicant_id = $1 and actor = $2 and source_table = 'applicant_change_events'`,
        [applicantId, adminId],
      );
      expect(activity.rows[0].n).toBe(1);
      const last = await pool.query(
        `select public.internal_office_last_activity($1) >= (select max(created_at) from public.applicant_change_events where applicant_id = $1) as counted`,
        [applicantId],
      );
      expect(last.rows[0].counted).toBe(true);
    });

    test("an Administrator needs the selected branch to authorize a historical receipt", async () => {
      const { applicantId } = await submittedApplicant("Mannheim");
      const authorize = (branch?: Branch) =>
        client.rpc("authorize_historical_receipt_generation", {
          p_applicant_id: applicantId,
          p_authorized_by: adminId,
          p_reason: "Nachträglich erforderlich",
          ...(branch ? { p_office_branch: branch } : {}),
        });
      expectRpcError(await authorize(), "P0002");
      expectRpcError(await authorize("Berlin"), "P0002");
      expect((await authorize("Mannheim")).error).toBeNull();
    });
  });
});
