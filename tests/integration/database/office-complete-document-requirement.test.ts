import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { completeEuApplicantProfile, createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

// Office "Erledigt" (office_complete_document_requirement,
// supabase/migrations/20261101100000_office_complete_document_requirement.sql, eligibility widened by
// 20261128090000_office_erledigt_all_missing_documents.sql): closes ONE outstanding document by hand, whether it
// was requested by Office (Nachreichung) or simply found missing automatically. The completion feeds the same
// source of truth as the Aktualisierung queue, the open-request check that
// authorizes Nachreichung uploads, and the automatic-reminder claim.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const SCHOOL = "school_certificate";
const UNIVERSITY = "university_enrollment_certificate";

describe.skipIf(!hasIsolatedTestEnvironment)("Office Erledigt for a Nachreichung", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let adminId: string;
  const adminEmail = generateSyntheticOfficeEmail();
  let otherBranchUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    adminId = (await ensureTestAdminUser(client, dbPool, { email: adminEmail, password: "Test-Password-1!" })).userId;
    otherBranchUserId = (await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, adminEmail);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.end();
  });

  /** A submitted applicant with two outstanding Nachreichungen requested by Office, nothing uploaded. */
  async function submittedWithTwoRequests() {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
    const ids: Record<string, string> = {};
    for (const type of [SCHOOL, UNIVERSITY]) {
      const { rows } = await dbPool.query(
        `insert into public.applicant_document_requirements (applicant_id, document_type, is_required)
         values ($1, $2, false) returning id`,
        [applicantId, type],
      );
      ids[type] = rows[0].id;
    }
    await request(applicantId, [SCHOOL, UNIVERSITY]);
    return { applicantId, school: ids[SCHOOL], university: ids[UNIVERSITY] };
  }

  async function request(applicantId: string, types: string[]) {
    await dbPool.query(
      `insert into public.applicant_document_reminders
         (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
       values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid', $2::text[], now())`,
      [applicantId, types],
    );
  }

  const complete = (applicantId: string, requirementId: string, userId = adminId, branch = "Mannheim") =>
    client.rpc("office_complete_document_requirement", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });

  async function outcome(applicantId: string, requirementId: string) {
    return (expectRpcSuccess(await complete(applicantId, requirementId)) as { outcome: string }[])[0].outcome;
  }

  type QueueRow = { applicant_id: string; documents: { document_type: string; state: string }[] };
  async function entry(applicantId: string) {
    const rows = expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" })) as QueueRow[];
    return rows.find((row) => row.applicant_id === applicantId);
  }

  // The queue also lists never-uploaded required documents ("missing", e.g. the
  // always-required infection-protection instruction). These tests are about
  // Nachreichung rows, so they read the non-missing rows and assert the missing
  // ones explicitly where it matters.
  async function nachreichungDocs(applicantId: string) {
    return ((await entry(applicantId))?.documents ?? []).filter((d) => d.state !== "missing");
  }

  async function openRequest(applicantId: string, requirementId: string) {
    return expectRpcSuccess(
      await client.rpc("applicant_has_open_document_request", { p_applicant_id: applicantId, p_requirement_id: requirementId }),
    );
  }

  async function count(table: string, applicantId: string) {
    const { rows } = await dbPool.query(`select count(*)::int as n from public.${table} where applicant_id = $1`, [applicantId]);
    return rows[0].n as number;
  }

  async function claim(applicantId: string, category: string, types: string[]) {
    return client.rpc("claim_automatic_document_reminder", {
      p_applicant_id: applicantId,
      p_category: category,
      p_recipient_email: "x@example.invalid",
      p_missing_document_types: types,
    });
  }

  test("completing one of two leaves the other open; only that requirement leaves the queue", async () => {
    const { applicantId, school, university } = await submittedWithTwoRequests();
    expect((await nachreichungDocs(applicantId)).map((d) => d.document_type).sort()).toEqual([SCHOOL, UNIVERSITY]);

    expect(await outcome(applicantId, school)).toBe("completed");

    expect(await nachreichungDocs(applicantId)).toEqual([expect.objectContaining({ document_type: UNIVERSITY, state: "waiting" })]);
    expect(await openRequest(applicantId, school)).toBe(false);
    expect(await openRequest(applicantId, university)).toBe(true);
    const closed = expectRpcSuccess(await client.rpc("applicant_manually_closed_requirement_ids", { p_applicant_id: applicantId })) as { requirement_id: string }[];
    expect(closed.map((row) => row.requirement_id)).toEqual([school]);
  });

  test("completing the last outstanding requirement removes the applicant from the queue", async () => {
    const { applicantId, school, university } = await submittedWithTwoRequests();
    await outcome(applicantId, school);
    await outcome(applicantId, university);
    // No Nachreichung remains. The applicant is still listed only because the
    // always-required infection-protection instruction was never uploaded.
    expect(await nachreichungDocs(applicantId)).toEqual([]);
    expect((await entry(applicantId))!.documents).toEqual([
      expect.objectContaining({ document_type: "infection_protection_instruction", state: "missing" }),
    ]);
  });

  test("records who and when, once; a repeat is an idempotent no-op", async () => {
    const { applicantId, school } = await submittedWithTwoRequests();
    expect(await outcome(applicantId, school)).toBe("completed");
    expect(await outcome(applicantId, school)).toBe("already_completed");

    const { rows } = await dbPool.query(
      "select completed_by, completed_at from public.applicant_document_requirement_completions where requirement_id = $1",
      [school],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].completed_by).toBe(adminId);
    expect(rows[0].completed_at).toBeInstanceOf(Date);
  });

  test("concurrent completions produce exactly one record", async () => {
    const { applicantId, school } = await submittedWithTwoRequests();
    const results = await Promise.all(Array.from({ length: 6 }, () => complete(applicantId, school)));
    const outcomes = results.map((r) => (expectRpcSuccess(r) as { outcome: string }[])[0].outcome);
    expect(outcomes.filter((o) => o === "completed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "already_completed")).toHaveLength(5);
    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_document_requirement_completions where requirement_id = $1", [school]);
    expect(rows[0].n).toBe(1);
  });

  test("creates no document and leaves requirements, reminders and history untouched", async () => {
    const { applicantId, school } = await submittedWithTwoRequests();
    const before = {
      documents: await count("applicant_documents", applicantId),
      reminders: await count("applicant_document_reminders", applicantId),
      requirements: await count("applicant_document_requirements", applicantId),
    };
    const { rows: remindersBefore } = await dbPool.query("select id, status, missing_document_types from public.applicant_document_reminders where applicant_id = $1 order by id", [applicantId]);

    await outcome(applicantId, school);

    expect(before.documents).toBe(0);
    expect(await count("applicant_documents", applicantId)).toBe(0);
    expect(await count("applicant_document_reminders", applicantId)).toBe(before.reminders);
    expect(await count("applicant_document_requirements", applicantId)).toBe(before.requirements);
    const { rows: remindersAfter } = await dbPool.query("select id, status, missing_document_types from public.applicant_document_reminders where applicant_id = $1 order by id", [applicantId]);
    expect(remindersAfter).toEqual(remindersBefore);
  });

  test("authorization: another branch, an unknown user and a foreign requirement are refused and write nothing", async () => {
    const a = await submittedWithTwoRequests();
    const b = await submittedWithTwoRequests();
    expectRpcError(await complete(a.applicantId, a.school, adminId, "Hannover"), "P0002");
    // Ordinary Office users, of this branch or naming their own, are refused outright.
    expectRpcError(await complete(a.applicantId, a.school, officeUserId), "42501");
    expectRpcError(await complete(a.applicantId, a.school, otherBranchUserId, "Hannover"), "42501");
    expectRpcError(await complete(a.applicantId, a.school, "00000000-0000-0000-0000-000000000001"), "P0002");
    expectRpcError(await complete(a.applicantId, b.school), "P0002");
    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_document_requirement_completions where applicant_id = any($1::uuid[])", [[a.applicantId, b.applicantId]]);
    expect(rows[0].n).toBe(0);
  });

  test("the RPCs are not callable by anon or authenticated clients", async () => {
    const { rows } = await dbPool.query(
      `select
         has_function_privilege('anon', 'public.office_complete_document_requirement(uuid,uuid,uuid,public.branch_enum)', 'execute') as anon_fn,
         has_function_privilege('authenticated', 'public.office_complete_document_requirement(uuid,uuid,uuid,public.branch_enum)', 'execute') as auth_fn,
         has_function_privilege('anon', 'public.applicant_manually_closed_requirement_ids(uuid)', 'execute') as anon_ids,
         has_function_privilege('authenticated', 'public.internal_requirement_manually_closed(uuid)', 'execute') as auth_internal,
         has_table_privilege('authenticated', 'public.applicant_document_requirement_completions', 'select') as auth_table,
         has_table_privilege('anon', 'public.applicant_document_requirement_completions', 'insert') as anon_table`,
    );
    expect(Object.values(rows[0])).toEqual([false, false, false, false, false, false]);
  });

  test("only an outstanding Nachreichung can be completed", async () => {
    const { applicantId, school } = await submittedWithTwoRequests();
    // No request for this requirement.
    const { rows } = await dbPool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required)
       values ($1, 'work_permit', false) returning id`,
      [applicantId],
    );
    expectRpcError(await complete(applicantId, rows[0].id), "P0003");

    // A supplied document awaiting review is "Nachgereicht", not outstanding.
    await dbPool.query(
      `insert into public.applicant_documents (applicant_id, requirement_id, document_type, original_filename, mime_type, file_size, storage_path, status, uploaded_at)
       values ($1, $2, $3, 'a.png', 'image/png', 10, $4, 'uploaded', now())`,
      [applicantId, school, SCHOOL, `${applicantId}/${school}/a.png`],
    );
    expectRpcError(await complete(applicantId, school), "P0003");
  });

  test("the automatic-reminder claim is refused for a closed requirement and unaffected for open ones", async () => {
    const { applicantId, school, university } = await submittedWithTwoRequests();
    await outcome(applicantId, school);

    // Computed before the completion, claimed after: nothing is claimed, and a retry without it works.
    const stale = expectRpcSuccess(await claim(applicantId, "standard", [SCHOOL, UNIVERSITY])) as unknown[];
    expect(stale).toEqual([]);
    expect(await dbPool.query("select 1 from public.applicant_document_reminders where applicant_id = $1 and reminder_type = 'automatic_reminder'", [applicantId]).then((r) => r.rowCount)).toBe(0);

    const fresh = expectRpcSuccess(await claim(applicantId, "standard", [UNIVERSITY])) as { reminder_id: string }[];
    expect(fresh).toHaveLength(1);
    expect(university).toBeTruthy();
  });

  test("a claim racing the completion either wins before it or is refused; never both recorded and closed-listed", async () => {
    const { applicantId, school } = await submittedWithTwoRequests();
    const [claimed] = await Promise.all([claim(applicantId, "standard", [SCHOOL]), complete(applicantId, school)]);
    expect(claimed.error).toBeNull();
    expect(await openRequest(applicantId, school)).toBe(false);
    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_document_requirement_completions where requirement_id = $1", [school]);
    expect(rows[0].n).toBe(1);
    // After the completion, a new claim for it is always refused.
    const retry = expectRpcSuccess(await claim(applicantId, "infection_protection", [SCHOOL])) as unknown[];
    expect(retry).toEqual([]);
  });

  test("a later Office request re-opens the requirement; the earlier completion stays on record", async () => {
    const { applicantId, school } = await submittedWithTwoRequests();
    await outcome(applicantId, school);
    expect((await nachreichungDocs(applicantId)).map((d) => d.document_type)).toEqual([UNIVERSITY]);

    await request(applicantId, [SCHOOL]);

    expect((await nachreichungDocs(applicantId)).map((d) => d.document_type).sort()).toEqual([SCHOOL, UNIVERSITY]);
    expect(await openRequest(applicantId, school)).toBe(true);
    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_document_requirement_completions where requirement_id = $1", [school]);
    expect(rows[0].n).toBe(1);
  });

  test("Nachreichung upload: the closed requirement refuses a new upload, the still-open one works", async () => {
    const { applicantId, school, university } = await submittedWithTwoRequests();
    await outcome(applicantId, school);
    const fixture = tinyPngFixture();
    const prepare = (requirementId: string) =>
      client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      });

    expectRpcError(await prepare(school), "P0003");

    const prep = expectRpcSuccess(await prepare(university)) as { document_id: string; storage_path: string }[];
    await uploadTinyFixture(client, prep[0].storage_path);
    tracker.trackStoragePath(prep[0].storage_path);
    expectRpcSuccess(await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep[0].document_id }));
    expect(await nachreichungDocs(applicantId)).toEqual([expect.objectContaining({ document_type: UNIVERSITY, state: "submitted" })]);
  });

  describe("Erledigt for automatically identified missing documents (never requested by Office)", () => {
    const INFECTION = "infection_protection_instruction";

    async function requirementId(applicantId: string, type: string) {
      const { rows } = await dbPool.query("select id from public.applicant_document_requirements where applicant_id = $1 and document_type = $2", [applicantId, type]);
      return rows[0].id as string;
    }

    async function missingTypes(applicantId: string) {
      return ((await entry(applicantId))?.documents ?? []).filter((d) => d.state === "missing").map((d) => d.document_type);
    }

    test("a missing (never requested) document can be marked Erledigt; only that requirement is closed", async () => {
      const { applicantId, school, university } = await submittedWithTwoRequests();
      const infection = await requirementId(applicantId, INFECTION);
      expect(await missingTypes(applicantId)).toContain(INFECTION);
      // Nothing ever asked for it: no Office request names it.
      const { rowCount } = await dbPool.query(
        "select 1 from public.applicant_document_reminders where applicant_id = $1 and $2 = any(missing_document_types)",
        [applicantId, INFECTION],
      );
      expect(rowCount).toBe(0);

      expect(await outcome(applicantId, infection)).toBe("completed");

      expect(await missingTypes(applicantId)).not.toContain(INFECTION);
      // The two requested Nachreichungen are untouched and still open.
      expect((await nachreichungDocs(applicantId)).map((d) => d.document_type).sort()).toEqual([SCHOOL, UNIVERSITY]);
      expect(await openRequest(applicantId, school)).toBe(true);
      expect(await openRequest(applicantId, university)).toBe(true);
      const closed = expectRpcSuccess(await client.rpc("applicant_manually_closed_requirement_ids", { p_applicant_id: applicantId })) as { requirement_id: string }[];
      expect(closed.map((row) => row.requirement_id)).toEqual([infection]);
    });

    test("it is recorded once with who and when; repeated and concurrent completions are idempotent", async () => {
      const { applicantId } = await submittedWithTwoRequests();
      const infection = await requirementId(applicantId, INFECTION);

      const results = await Promise.all(Array.from({ length: 5 }, () => complete(applicantId, infection)));
      const outcomes = results.map((r) => (expectRpcSuccess(r) as { outcome: string }[])[0].outcome);
      expect(outcomes.filter((o) => o === "completed")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "already_completed")).toHaveLength(4);
      expect(await outcome(applicantId, infection)).toBe("already_completed");

      const { rows } = await dbPool.query("select completed_by from public.applicant_document_requirement_completions where requirement_id = $1", [infection]);
      expect(rows).toEqual([{ completed_by: adminId }]);
    });

    test("it creates no document and touches no reminder; a reminder claim for it is refused afterwards", async () => {
      const { applicantId } = await submittedWithTwoRequests();
      const infection = await requirementId(applicantId, INFECTION);
      const before = { documents: await count("applicant_documents", applicantId), reminders: await count("applicant_document_reminders", applicantId) };

      await outcome(applicantId, infection);

      expect(await count("applicant_documents", applicantId)).toBe(before.documents);
      expect(await count("applicant_document_reminders", applicantId)).toBe(before.reminders);
      expect(expectRpcSuccess(await claim(applicantId, "standard", [INFECTION])) as unknown[]).toEqual([]);
    });

    test("another branch, an unknown user and another applicant's requirement are still refused", async () => {
      const a = await submittedWithTwoRequests();
      const b = await submittedWithTwoRequests();
      const infectionA = await requirementId(a.applicantId, INFECTION);
      expectRpcError(await complete(a.applicantId, infectionA, adminId, "Hannover"), "P0002");
      expectRpcError(await complete(a.applicantId, infectionA, "00000000-0000-0000-0000-000000000001"), "P0002");
      expectRpcError(await complete(b.applicantId, infectionA), "P0002");
      expect(await missingTypes(a.applicantId)).toContain(INFECTION);
    });

    test("only rows of the Aktualisierung list are eligible: not waived, not awaiting review, not an unsubmitted applicant's document", async () => {
      const { applicantId, school } = await submittedWithTwoRequests();
      const infection = await requirementId(applicantId, INFECTION);

      // Nicht erforderlich: not on the list, not completable.
      await dbPool.query("insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id) values ($1, $2)", [infection, applicantId]);
      expectRpcError(await complete(applicantId, infection), "P0003");

      // Awaiting review (Nachgereicht): not completable.
      await dbPool.query(
        `insert into public.applicant_documents (applicant_id, requirement_id, document_type, original_filename, mime_type, file_size, storage_path, status, uploaded_at)
         values ($1, $2, $3, 'a.png', 'image/png', 10, $4, 'uploaded', now())`,
        [applicantId, school, SCHOOL, `${applicantId}/${school}/b.png`],
      );
      expectRpcError(await complete(applicantId, school), "P0003");

      // Not submitted: nothing is "missing" on the Aktualisierung list yet.
      const unsubmitted = await createSyntheticApplicant(client);
      tracker.track(unsubmitted.applicantId);
      await completeEuApplicantProfile(client, unsubmitted.applicantId, { employmentV2: true });
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: unsubmitted.applicantId }));
      const unsubmittedInfection = await requirementId(unsubmitted.applicantId, INFECTION);
      expectRpcError(await complete(unsubmitted.applicantId, unsubmittedInfection), "P0003");
    });

    test("a document uploaded later (after Erledigt) is reviewed normally, and Erledigt only silences issues older than the close", async () => {
      const { applicantId } = await submittedWithTwoRequests();
      const infection = await requirementId(applicantId, INFECTION);
      await outcome(applicantId, infection);
      expect(await missingTypes(applicantId)).not.toContain(INFECTION);

      await dbPool.query(
        `insert into public.applicant_documents (applicant_id, requirement_id, document_type, original_filename, mime_type, file_size, storage_path, status, uploaded_at)
         values ($1, $2, $3, 'c.png', 'image/png', 10, $4, 'uploaded', now() + interval '1 minute')`,
        [applicantId, infection, INFECTION, `${applicantId}/${infection}/c.png`],
      );
      const doc = (await entry(applicantId))!.documents.find((d) => d.document_type === INFECTION);
      expect(doc?.state).toBe("submitted");
    });
  });
});
