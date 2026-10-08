import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { completeEuApplicantProfile, createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";
import {
  acquireClaim,
  callStaffUpdate,
  countEvents,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  finalizeClaim,
  getEditState,
  markExportReady,
  personalnummer,
  type StaffUpdateResult,
} from "../../helpers/staff-edit-fixtures";

// Real database concurrency between staff Bearbeiten and the export / submit /
// Lohn workflows. Races are made deterministic with a second connection that
// holds the competing transaction open while the database itself reports the
// other backend as blocked (pg_blocking_pids); nothing relies on a sleep for
// ordering.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("Staff Bearbeiten — concurrency", { timeout: 120_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  let officeUserId: string;
  let lohnUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" })).userId;
    lohnUserId = (await ensureTestLohnUser(client, { email: lohnEmail, password: "Lohn-Test-Password-1!", fullName: "Lena Lohn" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await pool.end();
  });

  async function waitUntilBlockedBehind(blockerPid: number, fn: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const rows = (
        await pool.query(
          `select pid from pg_stat_activity
           where datname = current_database()
             and $1::int = any (pg_blocking_pids(pid))
             and query ilike '%' || $2 || '%'`,
          [blockerPid, fn],
        )
      ).rows;
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no backend running ${fn} became blocked behind pid ${blockerPid}`);
  }

  async function openTx(): Promise<{ conn: PoolClient; pid: number }> {
    const conn = await pool.connect();
    await conn.query("begin");
    const { pid } = (await conn.query("select pg_backend_pid() as pid")).rows[0];
    return { conn, pid };
  }

  const EDIT_SQL =
    "select * from public.staff_update_applicant_profile($1::uuid, $2, $3::uuid, $4, $5::jsonb, $6::timestamptz)";

  async function addressPayload(id: string, overrides: Record<string, unknown>) {
    return { ...(await currentSectionValues(pool, id, "address")), ...overrides };
  }

  function rows(result: { data: unknown }): StaffUpdateResult[] {
    return result.data as StaffUpdateResult[];
  }

  test("Office edit first: the export claimed afterwards sees the corrected data", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await markExportReady(client, id, officeUserId);
    const state = await getEditState(client, officeUserId, "office", id);
    const values = await addressPayload(id, { street: "Korrigierte Straße" });

    const { conn, pid } = await openTx();
    try {
      const edit = await conn.query(EDIT_SQL, [officeUserId, "office", id, "address", JSON.stringify(values), state.version]);
      expect(edit.rows[0].outcome).toBe("saved");

      const pendingClaim = Promise.resolve(
        client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: id, p_office_branch: "Mannheim", p_office_user_id: officeUserId, p_scope: "full",
        }),
      );
      await waitUntilBlockedBehind(pid, "zvoove_export_acquire_claim");
      await conn.query("commit");
      const claim = expectRpcSuccess(await pendingClaim) as Array<{ export_claim_token: string }>;
      expect(claim).toHaveLength(1);
    } finally {
      conn.release();
    }
    // fetchPpExportFields reads the profile after the claim: it now holds the correction.
    const street = await pool.query("select street from public.applicant_profiles where applicant_id = $1", [id]);
    expect(street.rows[0].street).toBe("Korrigierte Straße");
    expect(await countEvents(pool, id)).toBe(1);
  });

  test("export claim first: the Office edit is refused and the profile cannot change under the snapshot", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await markExportReady(client, id, officeUserId);
    const state = await getEditState(client, officeUserId, "office", id);
    const values = await addressPayload(id, { street: "Zu spät" });

    const { conn, pid } = await openTx();
    try {
      const claim = await conn.query(
        "select * from public.zvoove_export_acquire_claim($1::uuid, 'Mannheim'::public.branch_enum, $2::uuid, 'full')",
        [id, officeUserId],
      );
      expect(claim.rows).toHaveLength(1);

      const pendingEdit = Promise.resolve(
        callStaffUpdate(client, { actorUserId: officeUserId, role: "office", applicantId: id, section: "address", values, version: state.version }),
      );
      await waitUntilBlockedBehind(pid, "staff_update_applicant_profile");
      await conn.query("commit");
      const result = rows(await pendingEdit)[0];
      expect(result).toMatchObject({ outcome: "blocked", block_reason: "export_in_progress" });
    } finally {
      conn.release();
    }
    expect((await currentSectionValues(pool, id, "address")).street).toBe("Musterstraße");
    expect(await countEvents(pool, id)).toBe(0);
  });

  test("a failed export releases the claim and Office may edit again", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await markExportReady(client, id, officeUserId);
    const token = await acquireClaim(client, id, officeUserId);
    expect((await getEditState(client, officeUserId, "office", id)).can_edit).toBe(false);
    await finalizeClaim(client, token, "failed", "zvoove_write_failed");
    const state = await getEditState(client, officeUserId, "office", id);
    expect(state.can_edit).toBe(true);
    const result = rows(
      await callStaffUpdate(client, {
        actorUserId: officeUserId, role: "office", applicantId: id, section: "address",
        values: await addressPayload(id, { city: "Nach Fehler" }), version: state.version,
      }),
    )[0];
    expect(result.outcome).toBe("saved");
  });

  test("successful finalize commits while an Office save is waiting: the save is refused (read-only from then on)", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await markExportReady(client, id, officeUserId);
    const token = await acquireClaim(client, id, officeUserId);
    // Office opened the form before the export started (the claim blocks editing, so read the version directly).
    const version = (await pool.query("select updated_at::text as v from public.applicant_profiles where applicant_id = $1", [id])).rows[0].v;
    const values = await addressPayload(id, { street: "Stale form" });

    const { conn, pid } = await openTx();
    try {
      await conn.query("select * from public.zvoove_export_finalize_attempt($1::uuid, 'success')", [token]);
      const pendingEdit = Promise.resolve(
        callStaffUpdate(client, { actorUserId: officeUserId, role: "office", applicantId: id, section: "address", values, version }),
      );
      await waitUntilBlockedBehind(pid, "staff_update_applicant_profile");
      await conn.query("commit");
      expect(rows(await pendingEdit)[0]).toMatchObject({ outcome: "blocked", block_reason: "exported_locked" });
    } finally {
      conn.release();
    }
    expect((await currentSectionValues(pool, id, "address")).street).toBe("Musterstraße");
    expect(await countEvents(pool, id)).toBe(0);
    expect((await getEditState(client, lohnUserId, "lohn", id)).can_edit).toBe(true);
  });

  test("staff vs staff: the second save of the same version is a conflict, not a silent overwrite", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    const state = await getEditState(client, officeUserId, "office", id);
    const first = await addressPayload(id, { street: "Staff A" });
    const second = await addressPayload(id, { street: "Staff B" });

    const { conn, pid } = await openTx();
    try {
      const a = await conn.query(EDIT_SQL, [officeUserId, "office", id, "address", JSON.stringify(first), state.version]);
      expect(a.rows[0].outcome).toBe("saved");
      const pendingB = Promise.resolve(
        callStaffUpdate(client, { actorUserId: officeUserId, role: "office", applicantId: id, section: "address", values: second, version: state.version }),
      );
      await waitUntilBlockedBehind(pid, "staff_update_applicant_profile");
      await conn.query("commit");
      expect(rows(await pendingB)[0].outcome).toBe("conflict");
    } finally {
      conn.release();
    }
    expect((await currentSectionValues(pool, id, "address")).street).toBe("Staff A");
    expect(await countEvents(pool, id)).toBe(1);
  });

  test("a conflict on one section also protects the others (profile-wide version): reload then save works", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    const stale = await getEditState(client, officeUserId, "office", id);
    const bank = await currentSectionValues(pool, id, "bank");
    expect(rows(await callStaffUpdate(client, {
      actorUserId: officeUserId, role: "office", applicantId: id, section: "address",
      values: await addressPayload(id, { city: "Erst" }), version: stale.version,
    }))[0].outcome).toBe("saved");
    const conflicted = rows(await callStaffUpdate(client, {
      actorUserId: officeUserId, role: "office", applicantId: id, section: "bank",
      values: { ...bank, account_holder: "Zweite Person" }, version: stale.version,
    }))[0];
    expect(conflicted.outcome).toBe("conflict");
    const fresh = await getEditState(client, officeUserId, "office", id);
    const retried = rows(await callStaffUpdate(client, {
      actorUserId: officeUserId, role: "office", applicantId: id, section: "bank",
      values: { ...bank, account_holder: "Zweite Person" }, version: fresh.version,
    }))[0];
    expect(retried.outcome).toBe("saved");
  });

  test("staff edit vs applicant submission: the edit waits, then is judged on the committed state", async () => {
    const { applicantId: id } = await createSyntheticApplicant(client);
    tracker.track(id);
    await completeEuApplicantProfile(client, id, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: id, p_personalnummer: personalnummer(), p_resource_type: "candidate",
        p_zvoove_resource_id: "300000002", p_zvoove_office_id: 100,
      }),
    );
    const before = await getEditState(client, officeUserId, "office", id);
    expect(before).toMatchObject({ can_edit: false, block_reason: "not_submitted" });
    const values = await addressPayload(id, { street: "Während Absenden" });

    const { conn, pid } = await openTx();
    try {
      await conn.query("select public.submit_applicant_onboarding($1::uuid, true, true, false, 'test-v1')", [id]);
      const pendingEdit = Promise.resolve(
        callStaffUpdate(client, { actorUserId: officeUserId, role: "office", applicantId: id, section: "address", values, version: before.version }),
      );
      await waitUntilBlockedBehind(pid, "staff_update_applicant_profile");
      await conn.query("commit");
      // The submission rewrote the profile (declarations): the form's version is stale -> conflict, nothing written.
      expect(rows(await pendingEdit)[0].outcome).toBe("conflict");
    } finally {
      conn.release();
    }
    expect((await currentSectionValues(pool, id, "address")).street).toBe("Musterstraße");
    expect(await countEvents(pool, id)).toBe(0);

    // After the submission, a fresh form can be saved.
    const fresh = await getEditState(client, officeUserId, "office", id);
    expect(fresh.can_edit).toBe(true);
    expect(rows(await callStaffUpdate(client, {
      actorUserId: officeUserId, role: "office", applicantId: id, section: "address", values, version: fresh.version,
    }))[0].outcome).toBe("saved");
  });

  test("Lohn edit is not blocked by a documents_only export claim and does not interfere with it", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await exportApplicant(client, id, officeUserId);
    const state = await getEditState(client, lohnUserId, "lohn", id);
    const values = await addressPayload(id, { street: "Lohn während Dokumentenexport" });

    const { conn } = await openTx();
    try {
      const claim = await conn.query(
        "select * from public.zvoove_export_acquire_claim($1::uuid, 'Mannheim'::public.branch_enum, $2::uuid, 'documents_only')",
        [id, officeUserId],
      );
      expect(claim.rows).toHaveLength(1);
      // The documents_only claim holds the zvoove_links row lock: a Lohn save must complete regardless.
      const result = rows(
        await callStaffUpdate(client, { actorUserId: lohnUserId, role: "lohn", applicantId: id, section: "address", values, version: state.version }),
      )[0];
      expect(result.outcome).toBe("saved");
      await conn.query("commit");
    } finally {
      conn.release();
    }
    // The claim survived the edit: the documents_only attempt is still pending and finalizes normally.
    const pending = await pool.query(
      "select count(*)::int as n from public.applicant_zvoove_export_attempts where applicant_id = $1 and scope = 'documents_only' and status = 'pending'",
      [id],
    );
    expect(pending.rows[0].n).toBe(1);
  });

  test("Lohn edit vs Erledigt: serialized on the workflow row, no deadlock, review not reopened", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await exportApplicant(client, id, officeUserId);
    const state = await getEditState(client, lohnUserId, "lohn", id);
    const values = await addressPayload(id, { city: "Während Erledigt" });

    const { conn, pid } = await openTx();
    try {
      await conn.query("select * from public.lohn_complete_applicant_review($1::uuid, $2::uuid)", [lohnUserId, id]);
      const pendingEdit = Promise.resolve(
        callStaffUpdate(client, { actorUserId: lohnUserId, role: "lohn", applicantId: id, section: "address", values, version: state.version }),
      );
      await waitUntilBlockedBehind(pid, "staff_update_applicant_profile");
      await conn.query("commit");
      expect(rows(await pendingEdit)[0].outcome).toBe("saved");
    } finally {
      conn.release();
    }
    const after = await getEditState(client, lohnUserId, "lohn", id);
    expect(after.lohn_changed_after_completion).toBe(true);
    const completions = await pool.query("select count(*)::int as n from public.lohn_review_completions where applicant_id = $1", [id]);
    expect(completions.rows[0].n).toBe(1);
  });

  test("mixed parallel load never deadlocks: exactly one winner per version, everything else conflict/blocked", async () => {
    const id = await createSubmittedApplicant(client, tracker);
    await markExportReady(client, id, officeUserId);
    const state = await getEditState(client, officeUserId, "office", id);
    const edits = ["A", "B", "C", "D"].map(async (suffix) =>
      callStaffUpdate(client, {
        actorUserId: officeUserId, role: "office", applicantId: id, section: "address",
        values: await addressPayload(id, { city: `Parallel ${suffix}` }), version: state.version,
      }),
    );
    const claim = client.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: id, p_office_branch: "Mannheim", p_office_user_id: officeUserId, p_scope: "full",
    });
    const reads = [1, 2, 3].map(() => getEditState(client, officeUserId, "office", id));
    const settled = await Promise.all([...edits, claim, ...reads]);
    for (const result of settled.slice(0, 4)) {
      const error = (result as { error: { code?: string } | null }).error;
      expect(error?.code, "no deadlock / serialization failure").toBeUndefined();
    }
    const outcomes = settled.slice(0, 4).map((r) => rows(r as { data: unknown })[0]);
    expect(outcomes.filter((o) => o.outcome === "saved").length).toBeLessThanOrEqual(1);
    expect(outcomes.every((o) => ["saved", "conflict", "blocked"].includes(o.outcome))).toBe(true);
    expect(await countEvents(pool, id)).toBe(outcomes.filter((o) => o.outcome === "saved").length);
  });
});
