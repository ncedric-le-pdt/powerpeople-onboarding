import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeNonEuApplicantProfile,
  createSyntheticApplicant,
  saveValidEmployment,
  saveValidEmploymentV2,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

// Explicit "Fertig" for a Nachreichung visit
// (supabase/migrations/20261012090000_nachreichung_completion.sql).
// Fertig is a state marker only: partial completion is allowed, nothing is
// verified/exported/emailed/closed by it, and uploads or new requests
// after it re-open the visit.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const RESIDENCE = "residence_permit";
const WORK = "work_permit";
const INFECTION = "infection_protection_instruction";

describe.skipIf(!hasIsolatedTestEnvironment)("Nachreichung Fertig", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [ids],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
  });

  async function requirementIdFor(applicantId: string, documentType: string): Promise<string> {
    const { data } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", documentType)
      .single();
    return data!.id as string;
  }

  async function upload(applicantId: string, documentType: string): Promise<string> {
    const requirementId = await requirementIdFor(applicantId, documentType);
    const fixture = tinyPngFixture();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    ) as { document_id: string; storage_path: string }[];
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep[0].document_id }),
    );
    return prep[0].document_id;
  }

  function prepareOnly(applicantId: string, requirementId: string) {
    const fixture = tinyPngFixture();
    return client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: fixture.filename,
      p_mime_type: fixture.mimeType,
      p_file_size: fixture.fileSize,
      p_replaced_document_id: null,
    });
  }

  /** Submitted non-EU applicant (university student: also has a certificate requirement), nothing uploaded. */
  async function submittedApplicant(): Promise<{ applicantId: string; email: string }> {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeNonEuApplicantProfile(client, applicantId, {
      residencePermitValidUntil: "2030-01-01",
      workPermitValidUntil: "2030-01-01",
    });
    expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { currentStatus: "university_student" }));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "test-v1",
      }),
    );
    return { applicantId, email };
  }

  async function request(applicantId: string, email: string, types: string[]) {
    expectRpcSuccess(
      await client.rpc("office_record_document_reminder", {
        p_applicant_id: applicantId,
        p_sent_by: officeUserId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: email,
        p_missing_document_types: types,
        p_recovery_token_id: null,
        p_office_branch: "Mannheim",
      }),
    );
  }

  async function state(applicantId: string) {
    const rows = expectRpcSuccess(
      await client.rpc("get_applicant_nachreichung_state", { p_applicant_id: applicantId }),
    ) as { finished: boolean }[];
    return rows[0];
  }

  async function finish(applicantId: string) {
    const rows = expectRpcSuccess(
      await client.rpc("complete_applicant_nachreichung", { p_applicant_id: applicantId }),
    ) as { finished: boolean; changed: boolean }[];
    return rows[0];
  }

  async function openTypes(applicantId: string): Promise<string[]> {
    const { rows } = await dbPool.query(
      `select req.document_type from public.applicant_document_requirements req
        where req.id in (select requirement_id from public.applicant_open_document_request_requirement_ids($1))
        order by 1`,
      [applicantId],
    );
    return rows.map((r) => r.document_type);
  }

  async function counts(applicantId: string) {
    const { rows } = await dbPool.query(
      `select (select count(*)::int from public.applicant_document_reminders where applicant_id = $1) as reminders,
              (select count(*)::int from public.applicant_documents where applicant_id = $1 and status = 'verified') as verified,
              (select count(*)::int from public.applicant_recovery_tokens where applicant_id = $1) as tokens,
              (select count(*)::int from public.applicant_zvoove_document_exports e
                 join public.applicant_documents d on d.id = e.applicant_document_id where d.applicant_id = $1) as exports,
              (select status from public.applicant_office_workflow where applicant_id = $1) as workflow`,
      [applicantId],
    );
    return rows[0];
  }

  test("0 of 3: Fertig is allowed, persists, and changes nothing else; all 3 stay Nachreichung offen and nothing is Nachgereicht", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE, WORK, INFECTION]);
    expect(await state(applicantId)).toEqual({ finished: false });
    const before = await counts(applicantId);

    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });
    expect(await state(applicantId)).toEqual({ finished: true });
    const { rows } = await dbPool.query(
      "select count(*)::int as n from public.applicant_nachreichung_completions where applicant_id = $1",
      [applicantId],
    );
    expect(rows[0].n).toBe(1);

    // Requests untouched, no side effects.
    expect(await openTypes(applicantId)).toEqual([INFECTION, RESIDENCE, WORK].sort());
    expect(await counts(applicantId)).toEqual(before);

    // Office: all three Nachreichung offen, nothing Nachgereicht.
    const queue = expectRpcSuccess(
      await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" }),
    ) as { applicant_id: string; needs_review: boolean; documents: { document_type: string; state: string }[] }[];
    const item = queue.find((row) => row.applicant_id === applicantId)!;
    expect(item.needs_review).toBe(false);
    // university_enrollment_certificate is a never-uploaded required document of
    // this fixture: it is listed as "missing", independent of the Nachreichung.
    expect(Object.fromEntries(item.documents.filter((d) => d.state !== "missing").map((d) => [d.document_type, d.state]))).toEqual({
      [RESIDENCE]: "waiting",
      [WORK]: "waiting",
      [INFECTION]: "waiting",
    });
    expect(item.documents.filter((d) => d.state === "missing").map((d) => d.document_type)).toEqual(["university_enrollment_certificate"]);
  });

  test("0-of-N Fertig is idempotent, and a later upload or request re-opens it", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE, WORK]);
    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });
    expect(await finish(applicantId)).toEqual({ finished: true, changed: false });

    await upload(applicantId, RESIDENCE);
    expect(await state(applicantId)).toEqual({ finished: false });
    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });

    await dbPool.query("select pg_sleep(0.05)");
    await request(applicantId, email, [INFECTION]);
    expect(await state(applicantId)).toEqual({ finished: false });
  });

  test("Fertig is refused when there is no open request to finish", async () => {
    const { applicantId } = await submittedApplicant();
    expectRpcError(await client.rpc("complete_applicant_nachreichung", { p_applicant_id: applicantId }), "P0003");
    expect(await state(applicantId)).toEqual({ finished: false });
  });

  test("uploading does not finish; Fertig with only 1 of 3 requested documents succeeds and leaves the other 2 open", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE, WORK, INFECTION]);
    const before = await counts(applicantId);

    const documentId = await upload(applicantId, RESIDENCE);
    expect(await state(applicantId)).toEqual({ finished: false });

    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });
    expect(await state(applicantId)).toEqual({ finished: true });

    // Requests stay open (uploaded one until verified, the other two untouched).
    expect(await openTypes(applicantId)).toEqual([INFECTION, RESIDENCE, WORK].sort());

    // Fertig verified/exported/emailed/changed nothing.
    const { rows } = await dbPool.query("select status from public.applicant_documents where id = $1", [documentId]);
    expect(rows[0].status).toBe("uploaded");
    expect(await counts(applicantId)).toEqual(before);
  });

  test("the Office queue still derives Nachgereicht for the supplied document and Nachreichung offen for the rest", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE, WORK, INFECTION]);
    await upload(applicantId, RESIDENCE);
    await finish(applicantId);

    const queue = expectRpcSuccess(
      await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" }),
    ) as { applicant_id: string; needs_review: boolean; documents: { document_type: string; state: string }[] }[];
    const item = queue.find((row) => row.applicant_id === applicantId)!;
    expect(item.needs_review).toBe(true);
    const byType = Object.fromEntries(item.documents.filter((d) => d.state !== "missing").map((d) => [d.document_type, d.state]));
    expect(byType).toEqual({ [RESIDENCE]: "submitted", [WORK]: "waiting", [INFECTION]: "waiting" });
  });

  test("Fertig is idempotent: a repeat (double click / refresh) changes nothing", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE]);
    await upload(applicantId, RESIDENCE);

    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });
    const { rows: first } = await dbPool.query(
      "select completed_at from public.applicant_nachreichung_completions where applicant_id = $1",
      [applicantId],
    );

    const results = await Promise.all([finish(applicantId), finish(applicantId), finish(applicantId)]);
    expect(results.every((r) => r.finished && !r.changed)).toBe(true);
    const { rows: after } = await dbPool.query(
      "select completed_at from public.applicant_nachreichung_completions where applicant_id = $1",
      [applicantId],
    );
    expect(after).toHaveLength(1);
    expect(after[0].completed_at).toEqual(first[0].completed_at);
    expect((await state(applicantId)).finished).toBe(true);
  });

  test("concurrent first clicks produce one row and exactly one change", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE]);
    await upload(applicantId, RESIDENCE);

    const results = await Promise.all([1, 2, 3, 4].map(() => finish(applicantId)));
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    const { rows } = await dbPool.query(
      "select count(*)::int as n from public.applicant_nachreichung_completions where applicant_id = $1",
      [applicantId],
    );
    expect(rows[0].n).toBe(1);
  });

  test("a later upload re-opens the visit; uploading everything then Fertig works", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE, WORK, INFECTION]);
    await upload(applicantId, RESIDENCE);
    await finish(applicantId);

    await upload(applicantId, WORK);
    expect(await state(applicantId)).toEqual({ finished: false });
    await upload(applicantId, INFECTION);
    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });
    expect((await state(applicantId)).finished).toBe(true);
  });

  test("a new request after Fertig re-opens the visit (the applicant can return later)", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE]);
    await upload(applicantId, RESIDENCE);
    await finish(applicantId);
    expect((await state(applicantId)).finished).toBe(true);

    await dbPool.query("select pg_sleep(0.05)");
    await request(applicantId, email, [WORK]);
    expect((await state(applicantId)).finished).toBe(false);

    await upload(applicantId, WORK);
    expect(await finish(applicantId)).toEqual({ finished: true, changed: true });
  });

  test("only requested document types are uploadable; the rest of the application stays locked", async () => {
    const { applicantId, email } = await submittedApplicant();
    await request(applicantId, email, [RESIDENCE]);
    await upload(applicantId, RESIDENCE);
    await finish(applicantId);

    const unrequested = await requirementIdFor(applicantId, "university_enrollment_certificate");
    expectRpcError(await prepareOnly(applicantId, unrequested), "P0003");
    expectRpcError(await saveValidEmployment(client, applicantId, { desiredStartDate: "2027-02-01" }), "P0003");
    const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicantId]);
    expect(rows[0].status).toBe("submitted");
  });

  test("an exported applicant stays exported, and Fertig exports nothing", async () => {
    const { applicantId, email } = await submittedApplicant();
    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: `fertig-${Date.now()}-${randomUUID()}`,
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000003",
        p_zvoove_office_id: 100,
      }),
    );
    const claim = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
        p_scope: "full",
      }),
    ) as Array<Record<string, unknown>>;
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: claim[0].export_claim_token,
        p_status: "success",
      }),
    );
    const attemptsBefore = await dbPool.query(
      "select count(*)::int as n from public.applicant_zvoove_export_attempts where applicant_id = $1",
      [applicantId],
    );

    await request(applicantId, email, [RESIDENCE]);
    await upload(applicantId, RESIDENCE);
    await finish(applicantId);

    const after = await counts(applicantId);
    expect(after.workflow).toBe("exported");
    expect(after.exports).toBe(0);
    expect(after.verified).toBe(0);
    const attemptsAfter = await dbPool.query(
      "select count(*)::int as n from public.applicant_zvoove_export_attempts where applicant_id = $1",
      [applicantId],
    );
    expect(attemptsAfter.rows[0].n).toBe(attemptsBefore.rows[0].n);
  });

  test("an in_progress applicant has no Nachreichung to finish, and an unknown applicant is not found", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcError(await client.rpc("complete_applicant_nachreichung", { p_applicant_id: applicantId }), "P0003");
    expectRpcError(
      await client.rpc("complete_applicant_nachreichung", { p_applicant_id: "00000000-0000-0000-0000-000000000000" }),
      "P0002",
    );
  });

  test("anon cannot execute the Fertig or state functions", async () => {
    const { applicantId } = await submittedApplicant();
    const anon = createTestAnonClient();
    expect((await anon.rpc("complete_applicant_nachreichung", { p_applicant_id: applicantId })).error).not.toBeNull();
    expect((await anon.rpc("get_applicant_nachreichung_state", { p_applicant_id: applicantId })).error).not.toBeNull();
  });

  describe("privileges (20261013090000_nachreichung_completion_privileges.sql)", () => {
    const TABLE = "public.applicant_nachreichung_completions";

    test("no client role or PUBLIC holds any privilege on the completion table", async () => {
      for (const role of ["anon", "authenticated", "service_role"]) {
        const { rows } = await dbPool.query<{ p: string; ok: boolean }>(
          `select p, has_table_privilege($1, '${TABLE}', p) as ok
           from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
          [role],
        );
        expect(rows.filter((r) => r.ok), role).toEqual([]);
      }
      const { rows: pub } = await dbPool.query(
        `select 1 from pg_class c, aclexplode(c.relacl) a
         where c.oid = '${TABLE}'::regclass and a.grantee = 0`,
      );
      expect(pub).toEqual([]);
      const { rows: cols } = await dbPool.query(
        `select 1 from pg_attribute a, aclexplode(a.attacl) x
         where a.attrelid = '${TABLE}'::regclass and a.attacl is not null and x.grantee <> 'postgres'::regrole`,
      );
      expect(cols).toEqual([]);
    });

    test("anon and authenticated cannot SELECT/INSERT/UPDATE/DELETE completion rows", async () => {
      const { applicantId } = await submittedApplicant();
      for (const role of ["anon", "authenticated"]) {
        for (const sql of [
          `select * from ${TABLE}`,
          `insert into ${TABLE} (applicant_id, completed_at) values ('${applicantId}', now())`,
          `update ${TABLE} set completed_at = now()`,
          `delete from ${TABLE}`,
        ]) {
          const conn = await dbPool.connect();
          try {
            await conn.query("begin");
            await conn.query(`set local role ${role}`);
            await expect(conn.query(sql), `${role}: ${sql}`).rejects.toMatchObject({ code: "42501" });
          } finally {
            await conn.query("rollback");
            conn.release();
          }
        }
      }
      const anon = createTestAnonClient();
      expect((await anon.from("applicant_nachreichung_completions").select("*")).error).not.toBeNull();
      expect(
        (await anon.from("applicant_nachreichung_completions").insert({ applicant_id: applicantId, completed_at: new Date().toISOString() })).error,
      ).not.toBeNull();
      // service_role needs no direct table access either: the RPCs are the only path.
      expect((await client.from("applicant_nachreichung_completions").select("*")).error).not.toBeNull();
    });

    test("only service_role may execute the completion RPCs; the internal helper is executable by no client role; all are hardened SECURITY DEFINER", async () => {
      const { rows } = await dbPool.query<{
        proname: string; anon: boolean; authn: boolean; svc: boolean; pub: boolean; definer: boolean; config: string[] | null; src: string;
      }>(
        `select p.proname,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as authn,
                has_function_privilege('service_role', p.oid, 'execute') as svc,
                exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as pub,
                p.prosecdef as definer, p.proconfig as config, p.prosrc as src
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname in ('internal_nachreichung_activity_at','get_applicant_nachreichung_state','complete_applicant_nachreichung')`,
      );
      expect(rows).toHaveLength(3);
      for (const fn of rows) {
        expect(fn).toMatchObject({ anon: false, authn: false, pub: false, definer: true });
        expect(fn.config).toEqual(['search_path=""']);
        expect(fn.svc).toBe(fn.proname !== "internal_nachreichung_activity_at");
      }
    });

    test("authenticated cannot execute the completion RPCs", async () => {
      const { applicantId } = await submittedApplicant();
      for (const fn of ["complete_applicant_nachreichung", "get_applicant_nachreichung_state"]) {
        const conn = await dbPool.connect();
        try {
          await conn.query("begin");
          await conn.query("set local role authenticated");
          await expect(conn.query(`select * from public.${fn}($1)`, [applicantId])).rejects.toMatchObject({ code: "42501" });
        } finally {
          await conn.query("rollback");
          conn.release();
        }
      }
    });
  });
});
