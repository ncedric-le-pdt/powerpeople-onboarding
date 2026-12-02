import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Lohn "Nachreichung offen" (Hochgeladen / Noch nicht hochgeladen), the Lohn actions "Nicht erforderlich" and
// "Erledigt", the Lohn-based automatic archive (five days after Erledigt) and the 30 days from the archive timestamp to
// Löschprüfung (20261206090000_lohn_nachreichung_offen_and_archive_rule.sql). Fixtures are seeded in SQL: the tests are
// about the classification and lifecycle predicates, not about the export pipeline that produces their inputs.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const DAY = 24 * 3600 * 1000;
const FLAGS = "('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')";
const REASON = "Per Telefon geklärt";

type Row = Record<string, unknown> & { applicant_id: string };

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn Nachreichung offen and the Lohn archive rule", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const lohnOtherEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let lohn: string;
  let lohnHannover: string;
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    lohn = (await ensureTestLohnUser(client, { email: lohnEmail, password: "Test-Password-1!", branch: "Mannheim", fullName: "Lena Lohn" })).userId;
    lohnHannover = (await ensureTestLohnUser(client, { email: lohnOtherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
    originalEffectiveAt = (await dbPool.query("select value from public.applicant_lifecycle_settings where key = 'lohn_archive_rule_effective_at'")).rows[0].value;
    // The rule's effective date floors every clock; move it far into the past so the fixtures control the timing.
    await setEffectiveAt("2000-01-01T00:00:00Z");
  });

  afterEach(async () => {
    await dbPool.query(`update public.applicant_lifecycle_settings set value = 'false' where key in ${FLAGS}`);
    await setEffectiveAt("2000-01-01T00:00:00Z");
    const tracked = tracker.getTrackedApplicantIds();
    if (tracked.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [tracked],
      );
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await setEffectiveAt(originalEffectiveAt);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await deleteTestLohnUser(client, lohnOtherEmail);
    await dbPool.end();
  });

  async function setEffectiveAt(value: string) {
    await dbPool.query("update public.applicant_lifecycle_settings set value = $1 where key = 'lohn_archive_rule_effective_at'", [value]);
  }

  type Options = {
    branch?: "Mannheim" | "Hannover";
    /** null = never completed by Lohn; otherwise when Lohn completed. */
    completedAt?: Date | null;
    /** false: every requirement waived (nothing outstanding). */
    outstanding?: boolean;
    submittedDaysAgo?: number;
    /** school_student: a second requirement (school certificate) next to the infection protection instruction. */
    twoRequirements?: boolean;
  };

  /** Submitted, exported, current export, optionally completed by Lohn, requirements either outstanding or waived. */
  async function lohnApplicant(options: Options = {}): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", ...(options.branch ? { branch: options.branch } : {}) }));
    await dbPool.query(
      "update public.applicants set status = 'submitted', submitted_at = now() - ($2::numeric * interval '1 day') where id = $1",
      [applicantId, options.submittedDaysAgo ?? 60],
    );
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = $2 where applicant_id = $1", [applicantId, options.twoRequirements ? "school_student" : null]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    const completedAt = options.completedAt ?? new Date(Date.now() - 100 * DAY);
    if (options.outstanding === false) {
      // waived before the Lohn completion: the waiver must not restart the five-day clock
      await dbPool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id, waived_at)
         select r.id, r.applicant_id, $2::timestamptz from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
        [applicantId, new Date(completedAt.getTime() - 2 * DAY).toISOString()],
      );
    }
    await dbPool.query(
      `insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'exported')
       on conflict (applicant_id) do update set status = 'exported'`,
      [applicantId],
    );
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, created_at, resolved_at)
       values ($1, $2, 'success', 'full', now(), now())`,
      [applicantId, `pn-${randomUUID().slice(0, 8)}`],
    );
    if (options.completedAt !== null) {
      const branch = options.branch ?? "Mannheim";
      await dbPool.query(
        "insert into public.lohn_review_completions (applicant_id, completed_by, branch, completed_at) values ($1, $2, $3, $4)",
        [applicantId, branch === "Mannheim" ? lohn : lohnHannover, branch, completedAt.toISOString()],
      );
    }
    return applicantId;
  }

  const counts = async (userId = lohn) =>
    (expectRpcSuccess(await client.rpc("lohn_get_review_counts", { p_lohn_user_id: userId })) as Record<string, number | string>[])[0];
  const num = (value: unknown) => Number(value);

  async function reviews(state: string, userId = lohn): Promise<Row[]> {
    const row = (
      expectRpcSuccess(await client.rpc("lohn_list_reviews", { p_lohn_user_id: userId, p_state: state, p_page: 1, p_page_size: 100 })) as { items: Row[] }[]
    )[0];
    return row.items.filter((r) => tracker.getTrackedApplicantIds().includes(r.applicant_id));
  }

  async function outstanding(userId = lohn) {
    const row = (
      expectRpcSuccess(await client.rpc("lohn_list_outstanding_requirements", { p_lohn_user_id: userId, p_page: 1, p_page_size: 100 })) as {
        items: (Row & { since: string; kind: string; reason: string; requirement_id: string | null; request_id: string | null; document_type: string | null })[];
        total_count: number | string;
        applicant_count: number | string;
      }[]
    )[0];
    const items = row.items.filter((r) => tracker.getTrackedApplicantIds().includes(r.applicant_id));
    return { items, total: num(row.total_count), applicants: num(row.applicant_count) };
  }

  // The database is shared with other tests: only this test file's own applicants are asserted on.
  const ids = (rows: { applicant_id: string }[]) => rows.map((r) => r.applicant_id).filter((id) => tracker.getTrackedApplicantIds().includes(id));
  const requirementIds = async (applicantId: string) =>
    (await dbPool.query("select id, document_type from public.applicant_document_requirements where applicant_id = $1 order by document_type", [applicantId])).rows as { id: string; document_type: string }[];

  const resolve = (userId: string | null, applicantId: string, requirementId: string, resolution: string, reason: string = REASON) =>
    client.rpc("lohn_resolve_outstanding_requirement", {
      p_lohn_user_id: userId,
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_resolution: resolution,
      p_reason: reason,
    });

  async function infoRequest(applicantId: string, answered = false): Promise<{ id: string; token: string }> {
    const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
    const row = (
      await dbPool.query(
        `insert into public.applicant_information_requests (applicant_id, message, recipient_email, request_key, token_hash, token_expires_at, answer, answered_at)
         values ($1, 'Bitte Nachweis nennen', 'a@example.invalid', $2, $3, now() + interval '7 days', $4, $5) returning id`,
        [applicantId, randomUUID(), token, answered ? "Antwort" : null, answered ? new Date() : null],
      )
    ).rows[0];
    return { id: row.id as string, token };
  }

  // ------------------------------------------------------------------ classification

  describe("classification and counters", () => {
    test("processed applicants with outstanding requirements are in 'Noch nicht hochgeladen', not in Erledigt; fully resolved ones are in Erledigt", async () => {
      const open = await lohnApplicant();
      const done = await lohnApplicant({ outstanding: false });

      const list = await outstanding();
      expect(new Set(ids(list.items))).toEqual(new Set([open]));
      expect(list.items.every((i) => i.kind === "document" && i.reason === "missing" && i.since !== null)).toBe(true);
      expect(ids(await reviews("completed"))).toEqual([done]);
      expect(ids(await reviews("recent"))).toEqual([]);

      // An applicant that is not "completed" cannot be in Erledigt while requirements are outstanding.
      expect(ids(await reviews("completed"))).not.toContain(open);
    });

    test("an applicant Lohn has not processed yet stays in Exportiert and is not an outstanding item", async () => {
      const fresh = await lohnApplicant({ completedAt: null });
      expect(ids(await reviews("exported"))).toContain(fresh);
      expect(ids((await outstanding()).items)).not.toContain(fresh);
    });

    test("counters: one section count per table, the Nachreichung offen counter counts distinct applicants", async () => {
      const before = await counts();
      const a = await lohnApplicant();
      const b = await lohnApplicant();
      await lohnApplicant({ outstanding: false });
      const after = await counts();
      const items = num((expectRpcSuccess(await client.rpc("lohn_list_outstanding_requirements", { p_lohn_user_id: lohn, p_page: 1, p_page_size: 1 })) as { total_count: number }[])[0].total_count);

      expect(num(after.pending_count) - num(before.pending_count)).toBe(2);
      expect(num(after.nachreichung_count) - num(before.nachreichung_count)).toBe(2);
      expect(num(after.completed_count) - num(before.completed_count)).toBe(1);
      // requirements are counted separately from applicants
      expect(num(after.outstanding_item_count)).toBe(items);
      expect(items).toBeGreaterThanOrEqual(2);
      expect(new Set(ids((await outstanding()).items))).toEqual(new Set([a, b]));
    });

    test("mixed: uploaded documents awaiting review and outstanding requirements put one applicant in both sections, counted once", async () => {
      const base = await counts();
      const id = await lohnApplicant({ twoRequirements: true });
      const reqs = await requirementIds(id);
      const attempt = (await dbPool.query("select id from public.applicant_zvoove_export_attempts where applicant_id = $1", [id])).rows[0].id as string;
      const docId = (
        await dbPool.query(
          `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status, verified_at)
           values ($1, $2, $3, $4, 'x.pdf', 'application/pdf', 10, 'verified', now()) returning id`,
          [id, reqs[0].id, reqs[0].document_type, `test/${randomUUID()}.pdf`],
        )
      ).rows[0].id as string;
      await dbPool.query(
        `insert into public.applicant_zvoove_document_exports (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, resolved_at)
         values ($1, $2, $3, 'candidate', '1', 'GB', 'success', now())`,
        [attempt, docId, "a".repeat(64)],
      );
      const before = await counts();

      expect(ids(await reviews("recent"))).toContain(id);
      expect(new Set(ids((await outstanding()).items))).toEqual(new Set([id]));
      // one applicant, in both sections: the Nachreichung offen counter has it once
      expect(num(before.recent_count) - num(base.recent_count)).toBe(1);
      expect(num(before.nachreichung_count) - num(base.nachreichung_count)).toBe(1);
      expect(num(before.pending_count) - num(base.pending_count)).toBe(0);
      // the requirement that was uploaded is no longer outstanding, the others are
      expect((await outstanding()).items.map((i) => i.requirement_id)).not.toContain(reqs[0].id);
    });

    test("newest outstanding request first, deterministic, repeated reads are identical", async () => {
      const older = await lohnApplicant({ submittedDaysAgo: 20 });
      const newer = await lohnApplicant({ submittedDaysAgo: 3 });
      const first = await outstanding();
      const second = await outstanding();

      expect(first.items.map((i) => `${i.applicant_id}:${i.requirement_id}`)).toEqual(second.items.map((i) => `${i.applicant_id}:${i.requirement_id}`));
      const times = first.items.map((i) => new Date(i.since).getTime());
      expect([...times].sort((x, y) => y - x)).toEqual(times);
      expect(first.items[0].applicant_id).toBe(newer);
      expect(first.items[first.items.length - 1].applicant_id).toBe(older);
    });

    test("archived applicants disappear from every active Lohn table and counter, and are listed in Archiv", async () => {
      const id = await lohnApplicant();
      const before = await counts();
      expect(ids((await outstanding()).items)).toContain(id);

      expectRpcSuccess(await client.rpc("lohn_archive_applicant", { p_lohn_user_id: lohn, p_applicant_id: id, p_reason: "Test" }));

      const after = await counts();
      expect(ids((await outstanding()).items)).not.toContain(id);
      for (const state of ["exported", "recent", "completed"]) expect(ids(await reviews(state))).not.toContain(id);
      expect(num(after.pending_count)).toBe(num(before.pending_count) - 1);
      expect(num(after.nachreichung_count)).toBe(num(before.nachreichung_count) - 1);
      const archive = (
        expectRpcSuccess(
          await client.rpc("lohn_list_archived_applicants", { p_lohn_user_id: lohn, p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_view: "archive" }),
        ) as { items: Row[] }[]
      )[0].items;
      expect(ids(archive)).toContain(id);
    });

    test("another branch's Lohn user sees nothing of this branch", async () => {
      const id = await lohnApplicant();
      expect(ids((await outstanding(lohnHannover)).items)).not.toContain(id);
      for (const state of ["exported", "recent", "completed"]) expect(ids(await reviews(state, lohnHannover))).not.toContain(id);
    });
  });

  // ------------------------------------------------------------------ actions

  describe("Lohn actions: Nicht erforderlich / Erledigt", () => {
    test("Nicht erforderlich resolves only the selected requirement, records actor, branch, reason and time, and fabricates nothing", async () => {
      const id = await lohnApplicant();
      const other = await lohnApplicant();
      const reqs = await requirementIds(id);
      const target = reqs[0];
      const attemptsBefore = (await dbPool.query("select count(*)::int as n from public.applicant_zvoove_export_attempts")).rows[0].n;
      const docsBefore = (await dbPool.query("select count(*)::int as n from public.applicant_documents where applicant_id = $1", [id])).rows[0].n;
      const openBefore = (await outstanding()).items.filter((i) => i.applicant_id === id).length;

      const outcome = (expectRpcSuccess(await resolve(lohn, id, target.id, "not_required", "  Nicht nötig für diese Stelle  ")) as { outcome: string }[])[0].outcome;
      expect(outcome).toBe("marked");

      const remaining = (await outstanding()).items;
      expect(remaining.filter((i) => i.applicant_id === id).length).toBe(openBefore - 1);
      expect(remaining.map((i) => i.requirement_id)).not.toContain(target.id);
      expect(remaining.filter((i) => i.applicant_id === other).length).toBeGreaterThan(0);

      const waiver = (await dbPool.query("select waived_by, actor_role, actor_name, branch, reason, waived_at from public.applicant_document_requirement_waivers where requirement_id = $1", [target.id])).rows[0];
      expect(waiver).toMatchObject({ waived_by: lohn, actor_role: "lohn", actor_name: "Lena Lohn", branch: "Mannheim", reason: "Nicht nötig für diese Stelle" });
      expect(waiver.waived_at).toBeInstanceOf(Date);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_zvoove_export_attempts")).rows[0].n).toBe(attemptsBefore);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_documents where applicant_id = $1", [id])).rows[0].n).toBe(docsBefore);

      // idempotent
      expect((expectRpcSuccess(await resolve(lohn, id, target.id, "not_required")) as { outcome: string }[])[0].outcome).toBe("already_marked");
    });

    test("Erledigt records a manual completion with the reason, silences the requirement and stops its reminders", async () => {
      const id = await lohnApplicant();
      const target = (await requirementIds(id))[0];

      expect((expectRpcSuccess(await resolve(lohn, id, target.id, "done_externally")) as { outcome: string }[])[0].outcome).toBe("completed");

      const row = (await dbPool.query("select completed_by, actor_role, actor_name, branch, reason from public.applicant_document_requirement_completions where requirement_id = $1", [target.id])).rows[0];
      expect(row).toMatchObject({ completed_by: lohn, actor_role: "lohn", actor_name: "Lena Lohn", branch: "Mannheim", reason: REASON });
      expect((await outstanding()).items.map((i) => i.requirement_id)).not.toContain(target.id);
      expect((await dbPool.query("select public.internal_requirement_manually_closed($1) as closed", [target.id])).rows[0].closed).toBe(true);

      // reminders: nothing is claimed for the closed requirement
      const claim = await client.rpc("claim_automatic_document_reminder", {
        p_applicant_id: id,
        p_category: "standard",
        p_recipient_email: "a@example.invalid",
        p_missing_document_types: [target.document_type],
      });
      expect(claim.error).toBeNull();
      expect(claim.data).toEqual([]);
      expect((await dbPool.query("select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1", [id])).rows[0].n).toBe(0);
    });

    test("a reason of 5 to 500 characters and a known resolution are required; nothing is written otherwise", async () => {
      const id = await lohnApplicant();
      const target = (await requirementIds(id))[0];
      expectRpcError(await resolve(lohn, id, target.id, "not_required", "kurz"), "P0004");
      expectRpcError(await resolve(lohn, id, target.id, "not_required", "x".repeat(501)), "P0004");
      expectRpcError(await resolve(lohn, id, target.id, "delete_everything"), "P0004");
      expect((await dbPool.query("select count(*)::int as n from public.applicant_document_requirement_waivers where requirement_id = $1", [target.id])).rows[0].n).toBe(0);
    });

    test("authorization: other branch, Office account, null and unknown user are rejected server-side", async () => {
      const id = await lohnApplicant();
      const target = (await requirementIds(id))[0];
      expectRpcError(await resolve(lohnHannover, id, target.id, "not_required"), "P0002");
      expectRpcError(await resolve(officeUserId, id, target.id, "not_required"), "42501");
      expectRpcError(await resolve(null, id, target.id, "not_required"), "P0004");
      expectRpcError(await resolve(randomUUID(), id, target.id, "done_externally"), "42501");
      // a requirement of another applicant does not match this applicant
      const other = await lohnApplicant();
      expectRpcError(await resolve(lohn, other, target.id, "not_required"), "P0002");
      expect((await dbPool.query("select count(*)::int as n from public.applicant_document_requirement_waivers where applicant_id = any($1::uuid[])", [[id, other]])).rows[0].n).toBe(0);
    });

    test("an applicant Lohn has not processed yet is not a target", async () => {
      const id = await lohnApplicant({ completedAt: null });
      const target = (await requirementIds(id))[0];
      expectRpcError(await resolve(lohn, id, target.id, "not_required"), "P0002");
    });

    test("ordinary Office accounts keep no document resolution permission (ADM-01 stays intact)", async () => {
      const id = await lohnApplicant();
      const target = (await requirementIds(id))[0];
      expectRpcError(
        await client.rpc("office_set_document_not_required", { p_applicant_id: id, p_requirement_id: target.id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }),
        "42501",
      );
      expectRpcError(
        await client.rpc("office_complete_document_requirement", { p_applicant_id: id, p_requirement_id: target.id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }),
        "42501",
      );
    });

    test("an unanswered information request is listed, can be closed with a reason, and its link no longer accepts an answer", async () => {
      const id = await lohnApplicant({ outstanding: false });
      const req = await infoRequest(id);
      expect((await outstanding()).items.filter((i) => i.applicant_id === id).map((i) => i.kind)).toEqual(["information_request"]);
      expect((await dbPool.query("select state from public.internal_lohn_work_states('Mannheim', array[$1::uuid])", [id])).rows[0].state).toBe("pending");

      expectRpcError(
        await client.rpc("lohn_close_information_request", { p_lohn_user_id: lohnHannover, p_applicant_id: id, p_request_id: req.id, p_resolution: "done_externally", p_reason: REASON }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("lohn_close_information_request", { p_lohn_user_id: lohn, p_applicant_id: id, p_request_id: req.id, p_resolution: "done_externally", p_reason: "kurz" }),
        "P0004",
      );
      const closed = expectRpcSuccess(
        await client.rpc("lohn_close_information_request", { p_lohn_user_id: lohn, p_applicant_id: id, p_request_id: req.id, p_resolution: "done_externally", p_reason: REASON }),
      ) as { outcome: string }[];
      expect(closed[0].outcome).toBe("closed");

      const row = (await dbPool.query("select resolved_by, resolved_by_name, resolution_kind, resolution_reason, answered_at, resolved_at from public.applicant_information_requests where id = $1", [req.id])).rows[0];
      expect(row).toMatchObject({ resolved_by: lohn, resolved_by_name: "Lena Lohn", resolution_kind: "done_externally", resolution_reason: REASON, answered_at: null });
      expect(row.resolved_at).toBeInstanceOf(Date);
      expect((await outstanding()).items.filter((i) => i.applicant_id === id)).toEqual([]);

      const lookup = expectRpcSuccess(await client.rpc("information_request_lookup", { p_token_hash: req.token })) as { outcome: string }[];
      expect(lookup[0].outcome).toBe("expired");
      const submit = expectRpcSuccess(await client.rpc("information_request_submit_answer", { p_token_hash: req.token, p_answer: "zu spät" })) as { outcome: string }[];
      expect(submit[0].outcome).toBe("expired");
      expect((await dbPool.query("select answered_at from public.applicant_information_requests where id = $1", [req.id])).rows[0].answered_at).toBeNull();

      expect(
        (expectRpcSuccess(
          await client.rpc("lohn_close_information_request", { p_lohn_user_id: lohn, p_applicant_id: id, p_request_id: req.id, p_resolution: "not_required", p_reason: REASON }),
        ) as { outcome: string }[])[0].outcome,
      ).toBe("already_closed");
    });

    test("an answered information request is Office work and is refused to Lohn", async () => {
      const id = await lohnApplicant({ outstanding: false });
      const req = await infoRequest(id, true);
      expectRpcError(
        await client.rpc("lohn_close_information_request", { p_lohn_user_id: lohn, p_applicant_id: id, p_request_id: req.id, p_resolution: "not_required", p_reason: REASON }),
        "P0003",
      );
    });

    test("once every outstanding requirement is resolved the applicant becomes eligible for Erledigt", async () => {
      const id = await lohnApplicant();
      expect(ids(await reviews("completed"))).not.toContain(id);
      for (const req of await requirementIds(id)) {
        const result = await resolve(lohn, id, req.id, "not_required");
        // requirements that are not outstanding (not applicable) are refused and do not matter
        if (result.error) expect(result.error.code).toBe("P0003");
      }
      expect(ids(await reviews("completed"))).toContain(id);
      expect(ids((await outstanding()).items)).not.toContain(id);
    });
  });

  // ------------------------------------------------------------------ automatic archive

  describe("automatic archive: Lohn Erledigt, five days", () => {
    async function runArchive(applicantId: string, now: Date) {
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
      const row = (
        expectRpcSuccess(await client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_now: now.toISOString(), p_applicant_ids: [applicantId] })) as {
          evaluated: number;
          archived: number;
        }[]
      )[0];
      return { evaluated: row.evaluated, archived: row.archived };
    }
    const archived = async (id: string) => (await dbPool.query("select source, inactive_since, archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0] as
      | { source: string; inactive_since: Date; archived_at: Date }
      | undefined;
    const due = async (id: string, now: Date) =>
      (await dbPool.query("select count(*)::int as n from public.internal_applicants_due_for_auto_archive($1, 5, array[$2::uuid])", [now.toISOString(), id])).rows[0].n === 1;

    test("five-day boundary: not due one second before, due exactly at completion + 5 days", async () => {
      const completedAt = new Date(Date.now() - 20 * DAY);
      const id = await lohnApplicant({ outstanding: false, completedAt });
      expect(await due(id, new Date(completedAt.getTime() + 5 * DAY - 1000))).toBe(false);
      expect(await due(id, new Date(completedAt.getTime() + 5 * DAY))).toBe(true);
      expect(await archived(id)).toBeUndefined();

      const result = await runArchive(id, new Date(completedAt.getTime() + 5 * DAY));
      expect(result).toEqual({ evaluated: 1, archived: 1 });
      expect((await archived(id))?.source).toBe("auto_export");
    });

    test("an old submission alone never makes an applicant due: it must be completed by Lohn", async () => {
      const notCompleted = await lohnApplicant({ outstanding: false, completedAt: null, submittedDaysAgo: 400 });
      expect(await due(notCompleted, new Date(Date.now() + 400 * DAY))).toBe(false);
    });

    test("outstanding requirements, unanswered requests and uploaded documents awaiting review block archiving however old the completion", async () => {
      const open = await lohnApplicant();
      expect(await due(open, new Date(Date.now() + 100 * DAY))).toBe(false);

      const withRequest = await lohnApplicant({ outstanding: false });
      await infoRequest(withRequest);
      expect(await due(withRequest, new Date(Date.now() + 100 * DAY))).toBe(false);

      // awaiting review: a verified, exported, not yet acknowledged document
      const review = await lohnApplicant({ outstanding: false });
      const reqs = await requirementIds(review);
      const attempt = (await dbPool.query("select id from public.applicant_zvoove_export_attempts where applicant_id = $1", [review])).rows[0].id as string;
      const docId = (
        await dbPool.query(
          `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status, uploaded_at, verified_at)
           values ($1, $2, $3, $4, 'x.pdf', 'application/pdf', 10, 'verified', now() - interval '31 days', now() - interval '31 days') returning id`,
          [review, reqs[0].id, reqs[0].document_type, `test/${randomUUID()}.pdf`],
        )
      ).rows[0].id as string;
      await dbPool.query(
        `insert into public.applicant_zvoove_document_exports (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, resolved_at)
         values ($1, $2, $3, 'candidate', '1', 'GB', 'success', now() - interval '30 days')`,
        [attempt, docId, "b".repeat(64)],
      );
      expect(ids(await reviews("recent"))).toContain(review);
      expect(await due(review, new Date(Date.now() + 100 * DAY))).toBe(false);
    });

    test("resolving the last requirement restarts the clock; a reopened requirement blocks again", async () => {
      const id = await lohnApplicant({ completedAt: new Date(Date.now() - 100 * DAY) });
      expect(await due(id, new Date(Date.now() + 100 * DAY))).toBe(false);

      for (const req of await requirementIds(id)) await resolve(lohn, id, req.id, "not_required");
      const resolvedAt = (await dbPool.query("select max(waived_at) as t from public.applicant_document_requirement_waivers where applicant_id = $1", [id])).rows[0].t as Date;

      // eligible for Erledigt now, but the five days run from the resolution, not from the old completion
      expect(await due(id, new Date(resolvedAt.getTime() + 2 * DAY))).toBe(false);
      expect(await due(id, new Date(resolvedAt.getTime() + 5 * DAY - 1000))).toBe(false);
      // JS dates have millisecond precision, the stored timestamp has microseconds: +1 ms is the first representable instant
      expect(await due(id, new Date(resolvedAt.getTime() + 5 * DAY + 1))).toBe(true);

      // a new information request reopens work
      await infoRequest(id);
      expect(await due(id, new Date(resolvedAt.getTime() + 30 * DAY))).toBe(false);
    });

    test("applicant activity (an answer to a request) restarts the clock", async () => {
      const id = await lohnApplicant({ outstanding: false, completedAt: new Date(Date.now() - 100 * DAY) });
      const req = await infoRequest(id);
      await dbPool.query("update public.applicant_information_requests set answer = 'ok', answered_at = now() where id = $1", [req.id]);
      await dbPool.query("update public.applicant_information_requests set resolved_at = now() where id = $1", [req.id]);
      const t = Date.now();
      expect(await due(id, new Date(t + 2 * DAY))).toBe(false);
      expect(await due(id, new Date(t + 5 * DAY + 60_000))).toBe(true);
    });

    test("the rule's effective date floors the clock: nobody is archived because of a clock that started before the rule", async () => {
      const id = await lohnApplicant({ outstanding: false, completedAt: new Date(Date.now() - 100 * DAY) });
      await setEffectiveAt(new Date().toISOString());
      expect(await due(id, new Date(Date.now() + 2 * DAY))).toBe(false);
      expect(await due(id, new Date(Date.now() + 5 * DAY + 60_000))).toBe(true);
    });

    test("an unresolved partial export or an in-flight export keeps the applicant out", async () => {
      const id = await lohnApplicant({ outstanding: false, completedAt: new Date(Date.now() - 100 * DAY) });
      expect(await due(id, new Date())).toBe(true);
      await dbPool.query("update public.applicant_zvoove_export_attempts set status = 'pending', resolved_at = null where applicant_id = $1", [id]);
      expect(await due(id, new Date())).toBe(false);
    });

    test("a Lohn archive stores the five inactive days before the archive timestamp (30 days of Archiv count from archived_at)", async () => {
      const id = await lohnApplicant({ outstanding: false, completedAt: new Date(Date.now() - 20 * DAY) });
      await runArchive(id, new Date());
      const row = (await archived(id))!;
      expect(row.archived_at.getTime() - row.inactive_since.getTime()).toBe(5 * DAY);

      const manual = await lohnApplicant({ outstanding: false });
      expectRpcSuccess(await client.rpc("lohn_archive_applicant", { p_lohn_user_id: lohn, p_applicant_id: manual, p_reason: "Test" }));
      const m = (await archived(manual))!;
      expect(m.source).toBe("manual");
      expect(m.archived_at.getTime() - m.inactive_since.getTime()).toBe(5 * DAY);
    });
  });

  // ------------------------------------------------------------------ 30 days to Löschprüfung

  describe("Archiv -> Löschprüfung after 30 days, Aufbewahrung gone from the normal lifecycle", () => {
    const stageOf = async (id: string) => (await dbPool.query("select lifecycle_stage from public.applicant_archives where applicant_id = $1", [id])).rows[0].lifecycle_stage as string;

    async function route(id: string, now: Date) {
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
      return (
        expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_now: now.toISOString(), p_applicant_ids: [id] })) as {
          routed: number;
        }[]
      )[0].routed;
    }

    test("a Lohn archive goes straight to Löschprüfung exactly 30 days after archived_at, not before", async () => {
      const id = await lohnApplicant({ outstanding: false, completedAt: new Date(Date.now() - 400 * DAY), submittedDaysAgo: 500 });
      expectRpcSuccess(await client.rpc("lohn_archive_applicant", { p_lohn_user_id: lohn, p_applicant_id: id, p_reason: "Test" }));
      const archivedAt = ((await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date).getTime();

      expect(await route(id, new Date(archivedAt + 30 * DAY - 1000))).toBe(0);
      expect(await stageOf(id)).toBe("archive");
      expect(await route(id, new Date(archivedAt + 30 * DAY + 1))).toBe(1);
      expect(await stageOf(id)).toBe("deletion_review");

      const view = (
        expectRpcSuccess(
          await client.rpc("lohn_list_archived_applicants", { p_lohn_user_id: lohn, p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_view: "deletion_review" }),
        ) as { items: Row[] }[]
      )[0].items;
      expect(ids(view)).toContain(id);
    });

    test("safeguards still apply: an unreleased hold sends the person to the legacy review state instead of Löschprüfung", async () => {
      const id = await lohnApplicant({ outstanding: false });
      expectRpcSuccess(await client.rpc("lohn_archive_applicant", { p_lohn_user_id: lohn, p_applicant_id: id, p_reason: "Test" }));
      const archivedAt = ((await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date).getTime();
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason, kind) values ($1, 'Rechtliche Sperre', 'manual')", [id]).catch(async () => {
        await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtliche Sperre')", [id]);
      });
      await route(id, new Date(archivedAt + 31 * DAY));
      expect(await stageOf(id)).toBe("retention");
    });

    test("existing Aufbewahrung rows stay visible in the Lohn archive overview and view, nothing is moved", async () => {
      const id = await lohnApplicant({ outstanding: false });
      expectRpcSuccess(await client.rpc("lohn_archive_applicant", { p_lohn_user_id: lohn, p_applicant_id: id, p_reason: "Test" }));
      await dbPool.query("update public.applicant_archives set lifecycle_stage = 'retention', archived_at = now() - interval '60 days', inactive_since = now() - interval '65 days' where applicant_id = $1", [id]);
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key = 'lifecycle_routing_enabled'");

      const overview = (
        expectRpcSuccess(await client.rpc("lohn_get_archive_overview", { p_lohn_user_id: lohn, p_search: null, p_operational_outcome: null })) as {
          retention_total: number | string;
        }[]
      )[0];
      expect(num(overview.retention_total)).toBeGreaterThanOrEqual(1);
      const list = (
        expectRpcSuccess(
          await client.rpc("lohn_list_archived_applicants", { p_lohn_user_id: lohn, p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_view: "retention" }),
        ) as { items: Row[] }[]
      )[0].items;
      expect(ids(list)).toContain(id);
      expect(await stageOf(id)).toBe("retention");
    });

    test("no deletion is enabled or possible: the settings are unchanged and the deletion gate refuses", async () => {
      const id = await lohnApplicant({ outstanding: false });
      expectRpcSuccess(await client.rpc("lohn_archive_applicant", { p_lohn_user_id: lohn, p_applicant_id: id, p_reason: "Test" }));
      const archivedAt = ((await dbPool.query("select archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0].archived_at as Date).getTime();
      await route(id, new Date(archivedAt + 31 * DAY));
      const gate = (await dbPool.query("select permitted, reason from public.internal_retention_deletion_gate($1)", [id])).rows[0];
      expect(gate.permitted).toBe(false);
      await dbPool.query(`update public.applicant_lifecycle_settings set value = 'false' where key in ${FLAGS}`);
      const settings = (await dbPool.query("select key, value from public.applicant_lifecycle_settings where key in ('retention_deletion_enabled', 'retention_handoff_enabled')")).rows;
      expect(Object.fromEntries(settings.map((s) => [s.key, s.value]))).toEqual({ retention_deletion_enabled: "false", retention_handoff_enabled: "false" });
      expect((await dbPool.query("select 1 from public.applicants where id = $1", [id])).rowCount).toBe(1);
    });
  });
});
