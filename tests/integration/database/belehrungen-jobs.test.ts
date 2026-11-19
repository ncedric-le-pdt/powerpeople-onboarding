import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

// Own test-only Zvoove office -> Frankfurt, same approach as the B2 suite.
const FRANKFURT_ZVOOVE_OFFICE = 910101;
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Due = { kind: string; applicant_id: string; ref_id: string; sequence: number };
type Claim = { outcome: string; send_id: string | null; recipient_email: string | null };

function token() {
  return createHash("sha256").update(randomBytes(32)).digest("hex");
}

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen reminders and renewal job (BEL-P6)", () => {
  let client: SupabaseClient;
  let db: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    db = createTestDatabasePool();
    await db.query(
      `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Frankfurt') on conflict do nothing`,
      [FRANKFURT_ZVOOVE_OFFICE],
    );
  });

  // The review is recorded through belehrung_record_renewal_review once the audited review record (its guard trigger
  // rejects a direct write) is part of the schema; before that it is a plain column. Works with or without it.
  async function markIntervalReviewed() {
    const fn = await db.query(`select to_regprocedure('public.belehrung_record_renewal_review(text,integer,text)') as f`);
    if (fn.rows[0].f === null) {
      await db.query(`update public.belehrung_settings set renewal_interval_reviewed_at = now()`);
      return;
    }
    const months = (await db.query(`select renewal_interval_months as m from public.belehrung_settings`)).rows[0].m as number;
    await db.query(`select public.belehrung_record_renewal_review($1, $2, $3)`, [
      "integration-test",
      months,
      `Ich bestätige das Erneuerungsintervall von ${months} Monaten für Sicherheitsbelehrung und Folgebelehrung`,
    ]);
  }

  async function resetSettings() {
    await db.query(`update public.belehrung_settings set
      live_sending_enabled = false, automatic_reminders_enabled = false, automatic_renewal_enabled = false,
      renewal_interval_reviewed_at = null, reminder_first_after_days = 3, reminder_second_after_days = 7,
      max_reminders = 2, renewal_lead_days = 30`);
  }

  afterEach(async () => {
    await resetSettings();
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await db.query(`delete from public.belehrung_invitation_events where applicant_id = any($1::uuid[])`, [ids]);
      await db.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
    }
    await tracker.cleanup(client, db);
  });

  afterAll(async () => {
    await resetSettings();
    await db.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [FRANKFURT_ZVOOVE_OFFICE]);
    await db.end();
  });

  async function exportedApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Frankfurt" }));
    await db.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate', '300000001', $3, 'Frankfurt')`,
      [applicantId, `job-${randomUUID()}`, FRANKFURT_ZVOOVE_OFFICE],
    );
    await db.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       select $1, l.personalnummer, 'candidate', '300000001', null, 'success', 'full', now()
       from public.zvoove_links l where l.applicant_id = $1`,
      [applicantId],
    ).catch(async () => {
      // initiated_by may be NOT NULL: fall back to any existing auth user.
      await db.query(
        `insert into public.applicant_zvoove_export_attempts
           (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
         select $1, l.personalnummer, 'candidate', '300000001', (select id from auth.users limit 1), 'success', 'full', now()
         from public.zvoove_links l where l.applicant_id = $1`,
        [applicantId],
      );
    });
    return applicantId;
  }

  /** An invited cycle with a SENT invitation first accepted `daysAgo` days ago. */
  async function sentInvitation(daysAgo: number): Promise<{ applicantId: string; invitationId: string; cycleId: string }> {
    const applicantId = await exportedApplicant();
    const cycle = await db.query(
      `insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start)
       values ($1, 1, 'initial', 'invited', current_date) returning id`,
      [applicantId],
    );
    const inv = await db.query(
      `insert into public.belehrung_invitations (cycle_id, status, trigger, sent_at)
       values ($1, 'sent', 'manual', now() - make_interval(days => $2)) returning id`,
      [cycle.rows[0].id, daysAgo],
    );
    return { applicantId, invitationId: inv.rows[0].id, cycleId: cycle.rows[0].id };
  }

  async function submittedCycle(dueInDays: number): Promise<{ applicantId: string; cycleId: string }> {
    const applicantId = await exportedApplicant();
    const cycle = await db.query(
      `insert into public.belehrung_cycles
         (applicant_id, cycle_number, origin, status, period_start, folgebelehrung_completed_at,
          sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
       values ($1, 1, 'initial', 'submitted', current_date - 335, now(), now(), now(), current_date + $2::int) returning id`,
      [applicantId, dueInDays],
    );
    return { applicantId, cycleId: cycle.rows[0].id };
  }

  async function due(applicantId: string): Promise<Due[]> {
    const { data, error } = await client.rpc("belehrung_job_list_due", { p_limit: 500 });
    expect(error).toBeNull();
    return (data as Due[]).filter((d) => d.applicant_id === applicantId);
  }

  async function claim(kind: string, refId: string, key: string, opts: { hourly?: number; cooldown?: number } = {}) {
    const result = await client.rpc("belehrung_job_claim_send", {
      p_kind: kind,
      p_ref_id: refId,
      p_token_hash: token(),
      p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      p_request_key: key,
      p_cooldown_seconds: opts.cooldown ?? 0,
      p_hourly_limit: opts.hourly ?? 100000,
    });
    return { error: result.error, row: (result.data as Claim[] | null)?.[0] };
  }

  const enableReminders = () =>
    db.query(`update public.belehrung_settings set automatic_reminders_enabled = true, live_sending_enabled = true`);
  const finalize = async (sendId: string, outcome: string) =>
    (await client.rpc("belehrung_job_finalize_send", { p_send_id: sendId, p_outcome: outcome, p_provider_message_id: "m1", p_error_code: outcome === "sent" ? null : "E" })).data;

  test("defaults are conservative and everything is off", async () => {
    const { rows } = await db.query(`select * from public.belehrung_settings`);
    expect(rows[0]).toMatchObject({
      automatic_reminders_enabled: false,
      automatic_renewal_enabled: false,
      reminder_first_after_days: 3,
      reminder_second_after_days: 7,
      max_reminders: 2,
      renewal_lead_days: 30,
      renewal_interval_reviewed_at: null,
    });
  });

  test("renewal automation is refused while the interval is not reviewed", async () => {
    await expect(db.query(`update public.belehrung_settings set automatic_renewal_enabled = true`)).rejects.toMatchObject({ code: "23514" });
    await markIntervalReviewed();
    await db.query(`update public.belehrung_settings set automatic_renewal_enabled = true`);
  });

  test("gate off: nothing is due, and a claim is refused without live sending", async () => {
    const { applicantId, invitationId } = await sentInvitation(10);
    expect(await due(applicantId)).toEqual([]);
    await db.query(`update public.belehrung_settings set automatic_reminders_enabled = true`);
    expect(await due(applicantId)).toHaveLength(1);
    const refused = await claim("reminder", invitationId, randomUUID());
    expect(refused.error?.code).toBe("P0005");
    const { rows } = await db.query(`select count(*)::int as n from public.belehrung_invitation_sends where invitation_id = $1`, [invitationId]);
    expect(rows[0].n).toBe(0);
  });

  test("reminders: offsets 3 and 7 days, max 2, and running twice sends once", async () => {
    const early = await sentInvitation(2);
    expect(await due(early.applicantId)).toEqual([]);
    await enableReminders();
    expect(await due(early.applicantId)).toEqual([]);

    const { applicantId, invitationId } = await sentInvitation(4);
    expect(await due(applicantId)).toEqual([{ kind: "reminder", applicant_id: applicantId, ref_id: invitationId, sequence: 1 }]);

    const key = `belehrung-reminder:${invitationId}:1`;
    const first = await claim("reminder", invitationId, key);
    expect(first.row?.outcome).toBe("claimed");
    expect(first.row?.recipient_email).toBeTruthy();
    expect(await finalize(first.row!.send_id!, "sent")).toBe("recorded");

    // Second run: same list entry is gone, and even a stale list cannot claim again.
    expect(await due(applicantId)).toEqual([]);
    expect((await claim("reminder", invitationId, key)).row?.outcome).toBe("duplicate_request");
    expect((await claim("reminder", invitationId, randomUUID())).row?.outcome).toBe("not_due");

    // 7 days after the invitation the second reminder is due, then never a third.
    await db.query(`update public.belehrung_invitations set sent_at = now() - interval '8 days' where id = $1`, [invitationId]);
    expect((await due(applicantId))[0]).toMatchObject({ sequence: 2 });
    const second = await claim("reminder", invitationId, `belehrung-reminder:${invitationId}:2`);
    expect(second.row?.outcome).toBe("claimed");
    expect(await finalize(second.row!.send_id!, "sent")).toBe("recorded");
    await db.query(`update public.belehrung_invitations set sent_at = now() - interval '60 days' where id = $1`, [invitationId]);
    expect(await due(applicantId)).toEqual([]);

    const { rows } = await db.query(
      `select count(*)::int as n from public.belehrung_invitation_events where invitation_id = $1 and event_type = 'reminder_sent'`,
      [invitationId],
    );
    expect(rows[0].n).toBe(2);
  });

  test("an unknown or failed reminder counts toward the maximum and is never retried", async () => {
    await enableReminders();
    await db.query(`update public.belehrung_settings set max_reminders = 1`);
    const { applicantId, invitationId } = await sentInvitation(10);
    const c = await claim("reminder", invitationId, `belehrung-reminder:${invitationId}:1`);
    expect(await finalize(c.row!.send_id!, "unknown")).toBe("recorded");
    expect(await due(applicantId)).toEqual([]);
  });

  test("a started cycle or a corrected-away invitation gets no reminder", async () => {
    await enableReminders();
    const started = await sentInvitation(10);
    await db.query(`update public.belehrung_cycles set status = 'in_progress' where id = $1`, [started.cycleId]);
    expect(await due(started.applicantId)).toEqual([]);
    const revoked = await sentInvitation(10);
    await db.query(`update public.belehrung_invitations set status = 'revoked', revoked_at = now() where id = $1`, [revoked.invitationId]);
    expect(await due(revoked.applicantId)).toEqual([]);
  });

  test("in-flight claim blocks a second concurrent claim; hourly limit is enforced for system sends", async () => {
    await enableReminders();
    const a = await sentInvitation(10);
    const b = await sentInvitation(10);
    const first = await claim("reminder", a.invitationId, randomUUID());
    expect(first.row?.outcome).toBe("claimed");
    expect((await claim("reminder", a.invitationId, randomUUID())).row?.outcome).toBe("in_flight");
    const { rows } = await db.query(`select count(*)::int as n from public.belehrung_invitation_sends where initiated_by is null and created_at > now() - interval '1 hour'`);
    expect((await claim("reminder", b.invitationId, randomUUID(), { hourly: rows[0].n })).row?.outcome).toBe("rate_limited");
  });

  test("renewal: only with automation on and the interval reviewed; creates the next cycle once", async () => {
    const { applicantId, cycleId } = await submittedCycle(20);
    await db.query(`update public.belehrung_settings set live_sending_enabled = true`);
    expect(await due(applicantId)).toEqual([]);
    await markIntervalReviewed();
    await db.query(`update public.belehrung_settings set automatic_renewal_enabled = true`);
    expect(await due(applicantId)).toEqual([{ kind: "renewal", applicant_id: applicantId, ref_id: cycleId, sequence: 2 }]);

    const key = `belehrung-renewal:${cycleId}`;
    const first = await claim("renewal", cycleId, key);
    expect(first.row?.outcome).toBe("claimed");
    expect(await finalize(first.row!.send_id!, "sent")).toBe("recorded");

    const { rows } = await db.query(
      `select c.cycle_number, c.origin, c.status, i.trigger, i.status as inv_status
       from public.belehrung_cycles c join public.belehrung_invitations i on i.cycle_id = c.id
       where c.applicant_id = $1 and c.cycle_number = 2`,
      [applicantId],
    );
    expect(rows).toEqual([{ cycle_number: 2, origin: "annual", status: "invited", trigger: "automatic", inv_status: "sent" }]);

    // Second run: nothing due, repeat claim is a duplicate, no third cycle.
    expect(await due(applicantId)).toEqual([]);
    expect((await claim("renewal", cycleId, key)).row?.outcome).toBe("duplicate_request");
    expect((await claim("renewal", cycleId, randomUUID())).row?.outcome).toBe("not_due");
    const count = await db.query(`select count(*)::int as n from public.belehrung_cycles where applicant_id = $1`, [applicantId]);
    expect(count.rows[0].n).toBe(2);
  });

  test("renewal is not due before the lead time; a failed renewal send is not retried automatically", async () => {
    await markIntervalReviewed();
    await db.query(`update public.belehrung_settings set automatic_renewal_enabled = true, live_sending_enabled = true`);
    const far = await submittedCycle(90);
    expect(await due(far.applicantId)).toEqual([]);
    const near = await submittedCycle(5);
    const c = await claim("renewal", near.cycleId, `belehrung-renewal:${near.cycleId}`);
    expect(await finalize(c.row!.send_id!, "failed")).toBe("recorded");
    expect(await due(near.applicantId)).toEqual([]);
  });
});
