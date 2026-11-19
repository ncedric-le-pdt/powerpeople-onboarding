import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcSuccess } from "../../helpers/rpc";

// BEL-P8: automatic first invitation for NEW applicants, protected go-live cutoff, historical paper marker.
// Own test-only Zvoove office -> Frankfurt (a branch no other file uses for Belehrungen counts).
const FRANKFURT_ZVOOVE_OFFICE = 910404;
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Due = { kind: string; applicant_id: string; ref_id: string; sequence: number };
type Claim = { outcome: string; send_id: string | null; recipient_email: string | null };

function token() {
  const raw = randomBytes(32).toString("base64url");
  return createHash("sha256").update(raw).digest("hex");
}

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen automatic first invitation (BEL-P8)", () => {
  let client: SupabaseClient;
  let db: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let otherBranchUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let initialSettings: { automatic_invitations_enabled: boolean; automatic_enabled_at: string | null; live_sending_enabled: boolean };

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    db = createTestDatabasePool();
    const { rows } = await db.query(
      `select automatic_invitations_enabled, automatic_enabled_at, live_sending_enabled from public.belehrung_settings`,
    );
    initialSettings = rows[0];
    await db.query(
      `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Frankfurt') on conflict do nothing`,
      [FRANKFURT_ZVOOVE_OFFICE],
    );
    officeUserId = (
      await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "P8 Tester", branch: "Frankfurt" })
    ).userId;
    otherBranchUserId = (
      await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", fullName: "P8 Anderer", branch: "Hannover" })
    ).userId;
  });

  /** The owner-level reset of the protected cutoff: the guard is disabled only for the duration of the statement. */
  async function setSettings(values: { cutoff: string | null; enabled: boolean; live?: boolean }) {
    const conn = await db.connect();
    try {
      await conn.query(`alter table public.belehrung_settings disable trigger belehrung_automatic_cutoff_guard`);
      await conn.query(
        `update public.belehrung_settings set automatic_invitations_enabled = $1, automatic_enabled_at = $2::timestamptz,
           live_sending_enabled = $3`,
        [values.enabled, values.cutoff, values.live ?? false],
      );
    } finally {
      await conn.query(`alter table public.belehrung_settings enable trigger belehrung_automatic_cutoff_guard`);
      conn.release();
    }
  }

  afterEach(async () => {
    await setSettings({
      cutoff: initialSettings.automatic_enabled_at,
      enabled: initialSettings.automatic_invitations_enabled,
      live: initialSettings.live_sending_enabled,
    });
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await db.query(`delete from public.belehrung_invitation_events where applicant_id = any($1::uuid[])`, [ids]);
      await db.query(`delete from public.belehrung_invitation_emails where applicant_id = any($1::uuid[])`, [ids]);
      await db.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
    }
    await tracker.cleanup(client, db);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await db.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [FRANKFURT_ZVOOVE_OFFICE]);
    await db.end();
  });

  const HOURS = (h: number) => `now() - interval '${h} hours'`;

  /** A Frankfurt applicant with a verified link; exports are given as [status, resolved_at SQL expression]. */
  async function applicant(options: {
    exports: [string, string][];
    link?: "verified" | "no_resource" | "none";
    email?: string | null;
    archived?: boolean;
  }): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Frankfurt" }));
    const link = options.link ?? "verified";
    const personalnummer = `p8-${randomUUID()}`;
    if (link !== "none") {
      await db.query(
        `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
         values ($1, $2, 'candidate', $3, $4, 'Frankfurt')`,
        [applicantId, personalnummer, link === "verified" ? "300000001" : null, FRANKFURT_ZVOOVE_OFFICE],
      );
    }
    for (const [status, at] of options.exports) {
      await db.query(
        `insert into public.applicant_zvoove_export_attempts
           (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
         values ($1, $2, 'candidate', '300000001', $3, $4, 'full', ${at})`,
        [applicantId, personalnummer, officeUserId, status],
      );
    }
    if (options.email !== undefined) {
      await db.query(`update public.applicants set email = $2 where id = $1`, [applicantId, options.email]);
    }
    if (options.archived) await db.query(`update public.applicants set status = 'archived' where id = $1`, [applicantId]);
    return applicantId;
  }

  async function due(applicantId: string): Promise<Due[]> {
    const { data, error } = await client.rpc("belehrung_job_list_due", { p_limit: 500 });
    expect(error).toBeNull();
    return (data as Due[]).filter((d) => d.applicant_id === applicantId && d.kind === "initial");
  }

  async function exceptionReason(applicantId: string): Promise<string | null> {
    const { data, error } = await client.rpc("office_list_belehrung_automatic_exceptions", {
      p_office_user_id: officeUserId,
      p_office_branch: "Frankfurt",
    });
    expect(error).toBeNull();
    const row = (data as { applicant_id: string; reason: string }[]).find((r) => r.applicant_id === applicantId);
    return row?.reason ?? null;
  }

  async function jobClaim(applicantId: string, sequence = 1, key?: string) {
    const result = await client.rpc("belehrung_job_claim_send", {
      p_kind: "initial",
      p_ref_id: applicantId,
      p_token_hash: token(),
      p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      p_request_key: key ?? `belehrung-initial:${applicantId}:${sequence}`,
      p_cooldown_seconds: 0,
      p_hourly_limit: 1000,
    });
    return { error: result.error, row: (result.data as Claim[] | null)?.[0] };
  }

  // Go-live was one hour ago in these tests: "new" = first export after it, "historical" = before it.
  async function goLive(enabled = true, live = true) {
    const { rows } = await db.query(`select (${HOURS(1)})::text as t`);
    await setSettings({ cutoff: rows[0].t as string, enabled, live });
  }

  describe("migration safety and the protected cutoff", () => {
    test("nothing is enabled by default", () => {
      expect(initialSettings.automatic_invitations_enabled).toBe(false);
      expect(initialSettings.automatic_enabled_at).toBeNull();
    });

    test("without a cutoff everybody is historical (fail closed) and nobody is due", async () => {
      await setSettings({ cutoff: null, enabled: false });
      const a = await applicant({ exports: [["success", "now()"]] });
      const { rows } = await db.query(`select public.internal_belehrung_is_historical(now()) as h`);
      expect(rows[0].h).toBe(true);
      expect(await due(a)).toEqual([]);
    });

    test("the cutoff is set once, never backdated, never moved or cleared; the flag needs a reached cutoff", async () => {
      await setSettings({ cutoff: null, enabled: false });
      await expect(db.query(`update public.belehrung_settings set automatic_invitations_enabled = true`)).rejects.toMatchObject({
        code: "P0006",
      });
      await expect(
        db.query(`update public.belehrung_settings set automatic_enabled_at = now() - interval '1 day'`),
      ).rejects.toMatchObject({ code: "P0006" });
      await db.query(`update public.belehrung_settings set automatic_enabled_at = now() + interval '1 day'`);
      await expect(db.query(`update public.belehrung_settings set automatic_invitations_enabled = true`)).rejects.toMatchObject({
        code: "P0006",
      });
      await expect(
        db.query(`update public.belehrung_settings set automatic_enabled_at = now() + interval '2 days'`),
      ).rejects.toMatchObject({ code: "P0006" });
      await expect(db.query(`update public.belehrung_settings set automatic_enabled_at = null`)).rejects.toMatchObject({
        code: "P0006",
      });
    });
  });

  describe("classification and automatic eligibility", () => {
    test("a new applicant (first success after go-live) is due exactly once; the gate flag decides", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive(false);
      expect(await due(a)).toEqual([]);
      await goLive(true);
      expect(await due(a)).toEqual([{ kind: "initial", applicant_id: a, ref_id: a, sequence: 1 }]);
    });

    test("a historical applicant (first success before go-live) is never due, even after a later re-export", async () => {
      const a = await applicant({ exports: [["success", HOURS(5)], ["already_current", "now()"]] });
      await goLive();
      expect(await due(a)).toEqual([]);
      expect(await exceptionReason(a)).toBeNull();
    });

    test("pre-go-live partial_success followed by post-go-live success: stays historical, no automatic invitation", async () => {
      const a = await applicant({ exports: [["partial_success", HOURS(5)], ["success", "now()"]] });
      await goLive();
      const { rows } = await db.query(
        `select public.internal_belehrung_is_historical(e.exported_at) as h
           from public.internal_belehrung_confirmed_exports('Frankfurt') e where e.applicant_id = $1`,
        [a],
      );
      expect(rows[0].h).toBe(true);
      expect(await due(a)).toEqual([]);
    });

    test("a post-go-live partial_success alone never triggers sending and is an Office exception", async () => {
      const a = await applicant({ exports: [["partial_success", "now()"]] });
      await goLive();
      expect(await due(a)).toEqual([]);
      expect(await exceptionReason(a)).toBe("partial_export_only");
      await db.query(
        `insert into public.applicant_zvoove_export_attempts
           (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
         select $1, l.personalnummer, 'candidate', '300000001', $2, 'success', 'full', now() from public.zvoove_links l where l.applicant_id = $1`,
        [a, officeUserId],
      );
      expect((await due(a)).length).toBe(1);
      expect(await exceptionReason(a)).toBeNull();
    });

    test("permanent failures are never due (no endless retry) and carry a reason; fixing the cause makes it due again", async () => {
      await goLive();
      const noEmail = await applicant({ exports: [["success", "now()"]], email: "" });
      const badEmail = await applicant({ exports: [["success", "now()"]], email: "not-an-email" });
      const noLink = await applicant({ exports: [["success", "now()"]], link: "none" });
      const noResource = await applicant({ exports: [["success", "now()"]], link: "no_resource" });

      for (const id of [noEmail, badEmail, noLink, noResource]) expect(await due(id)).toEqual([]);
      expect(await exceptionReason(noEmail)).toBe("missing_email");
      expect(await exceptionReason(badEmail)).toBe("invalid_email");
      expect(await exceptionReason(noLink)).toBe("no_verified_link");
      expect(await exceptionReason(noResource)).toBe("no_verified_link");

      await db.query(`insert into public.belehrung_invitation_emails (applicant_id, email, changed_by) values ($1, $2, $3)`, [
        badEmail,
        "korrigiert@example.test",
        officeUserId,
      ]);
      expect((await due(badEmail)).length).toBe(1);
      expect(await exceptionReason(badEmail)).toBeNull();
    });

    test("an archived applicant is never due", async () => {
      await goLive();
      const a = await applicant({ exports: [["success", "now()"]], archived: true });
      expect(await due(a)).toEqual([]);
    });

    test("the exception list is branch scoped and refuses a foreign-branch office user", async () => {
      await goLive();
      await applicant({ exports: [["partial_success", "now()"]] });
      const other = await client.rpc("office_list_belehrung_automatic_exceptions", {
        p_office_user_id: otherBranchUserId,
        p_office_branch: "Frankfurt",
      });
      expect(other.error?.code).toBe("P0002");
      const hannover = await client.rpc("office_list_belehrung_automatic_exceptions", {
        p_office_user_id: otherBranchUserId,
        p_office_branch: "Hannover",
      });
      expect(hannover.error).toBeNull();
      expect((hannover.data as { reason: string }[]).filter((r) => r.reason === "partial_export_only")).toEqual([]);
    });
  });

  describe("claim, idempotency and recovery for the automatic first invitation", () => {
    test("live sending off: the claim is refused (P0005) and creates nothing", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive(true, false);
      const { error } = await jobClaim(a);
      expect(error?.code).toBe("P0005");
      const { rows } = await db.query(`select count(*)::int as n from public.belehrung_cycles where applicant_id = $1`, [a]);
      expect(rows[0].n).toBe(0);
    });

    test("claims once: cycle 1 + automatic invitation; a repeated key is a duplicate and a second key is in flight", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const first = await jobClaim(a);
      expect(first.row?.outcome).toBe("claimed");
      expect((await jobClaim(a)).row?.outcome).toBe("duplicate_request");
      expect((await jobClaim(a, 1, `other-${randomUUID()}`)).row?.outcome).toBe("in_flight");

      const { rows } = await db.query(
        `select c.cycle_number, c.origin, i.trigger, i.status, i.initiated_by, i.historical_confirmed
           from public.belehrung_cycles c join public.belehrung_invitations i on i.cycle_id = c.id where c.applicant_id = $1`,
        [a],
      );
      expect(rows).toEqual([
        { cycle_number: 1, origin: "initial", trigger: "automatic", status: "pending", initiated_by: null, historical_confirmed: false },
      ]);
      expect(await due(a)).toEqual([]);
    });

    test("an unknown provider outcome keeps the applicant blocked until Office resolves it", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const claim = await jobClaim(a);
      const finalize = await client.rpc("belehrung_job_finalize_send", {
        p_send_id: claim.row?.send_id,
        p_outcome: "unknown",
        p_provider_message_id: null,
        p_error_code: "SEND_THREW",
      });
      expect(finalize.data).toBe("recorded");
      expect(await due(a)).toEqual([]);
      expect((await jobClaim(a, 2)).row?.outcome).toBe("not_due");
    });

    test("a confirmed send moves the cycle to invited and the applicant is never due again", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const claim = await jobClaim(a);
      await client.rpc("belehrung_job_finalize_send", {
        p_send_id: claim.row?.send_id,
        p_outcome: "sent",
        p_provider_message_id: "msg-1",
        p_error_code: null,
      });
      const { rows } = await db.query(`select status from public.belehrung_cycles where applicant_id = $1`, [a]);
      expect(rows[0].status).toBe("invited");
      expect(await due(a)).toEqual([]);
    });

    test("confirmed failures are retried at most three times with a growing wait, then become an Office exception", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        expect((await due(a)).map((i) => i.sequence)).toEqual([attempt]);
        const claim = await jobClaim(a, attempt);
        expect(claim.row?.outcome).toBe("claimed");
        await client.rpc("belehrung_job_finalize_send", {
          p_send_id: claim.row?.send_id,
          p_outcome: "failed",
          p_provider_message_id: null,
          p_error_code: "PROVIDER_REJECTED",
        });
        if (attempt < 3) {
          expect(await due(a)).toEqual([]);
          expect(await exceptionReason(a)).toBeNull();
          await db.query(
            `update public.belehrung_invitation_sends s set finalized_at = now() - interval '5 hours'
               from public.belehrung_invitations i, public.belehrung_cycles c
              where s.invitation_id = i.id and i.cycle_id = c.id and c.applicant_id = $1`,
            [a],
          );
        }
      }
      expect(await due(a)).toEqual([]);
      expect(await exceptionReason(a)).toBe("send_failed_exhausted");
      const { rows } = await db.query(`select count(*)::int as n from public.belehrung_cycles where applicant_id = $1`, [a]);
      expect(rows[0].n).toBe(1);
    });

    test("the first wait after a failure is 15 minutes", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const claim = await jobClaim(a);
      await client.rpc("belehrung_job_finalize_send", {
        p_send_id: claim.row?.send_id,
        p_outcome: "failed",
        p_provider_message_id: null,
        p_error_code: "PROVIDER_REJECTED",
      });
      await db.query(
        `update public.belehrung_invitation_sends s set finalized_at = now() - interval '16 minutes'
           from public.belehrung_invitations i, public.belehrung_cycles c
          where s.invitation_id = i.id and i.cycle_id = c.id and c.applicant_id = $1`,
        [a],
      );
      expect((await due(a)).map((i) => i.sequence)).toEqual([2]);
    });
  });

  describe("concurrent scheduler runs and Office actions", () => {
    async function manualClaimRaw(applicantId: string, confirmed: boolean) {
      const result = await client.rpc("office_claim_belehrung_invitation", {
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_office_branch: "Frankfurt",
        p_kind: "initial",
        p_token_hash: token(),
        p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        p_request_key: randomUUID(),
        p_cooldown_seconds: 0,
        p_hourly_limit: 1000,
        p_historical_confirmed: confirmed,
      });
      return (result.data as Claim[] | null)?.[0]?.outcome ?? `error:${result.error?.code}`;
    }

    async function counts(applicantId: string) {
      const { rows } = await db.query(
        `select (select count(*)::int from public.belehrung_cycles where applicant_id = $1) as cycles,
                (select count(*)::int from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1) as invitations,
                (select count(*)::int from public.belehrung_invitation_sends s join public.belehrung_invitations i on i.id = s.invitation_id
                   join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1) as sends`,
        [applicantId],
      );
      return rows[0] as { cycles: number; invitations: number; sends: number };
    }

    test("several scheduler runs claiming the same applicant at once create exactly one send", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      // Same deterministic key (two runs that read the same due list) and different keys (a stale list): both safe.
      const sameKey = await Promise.all(Array.from({ length: 6 }, () => jobClaim(a)));
      const outcomes = sameKey.map((r) => r.row?.outcome ?? `error:${r.error?.code}`).sort();
      expect(outcomes.filter((o) => o === "claimed")).toHaveLength(1);
      expect(outcomes.filter((o) => o !== "claimed").every((o) => o === "duplicate_request" || o === "in_flight" || o === "not_due")).toBe(true);
      expect(await counts(a)).toEqual({ cycles: 1, invitations: 1, sends: 1 });

      const b = await applicant({ exports: [["success", "now()"]] });
      const differentKeys = await Promise.all(Array.from({ length: 6 }, (_, i) => jobClaim(b, 1, `run-${i}-${randomUUID()}`)));
      const diff = differentKeys.map((r) => r.row?.outcome ?? `error:${r.error?.code}`);
      expect(diff.filter((o) => o === "claimed")).toHaveLength(1);
      expect(diff.filter((o) => o !== "claimed").every((o) => o === "in_flight" || o === "not_due")).toBe(true);
      expect(await counts(b)).toEqual({ cycles: 1, invitations: 1, sends: 1 });
    });

    test("a scheduler run and an Office action racing for the same new applicant produce one invitation", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const [auto, manual] = await Promise.all([jobClaim(a), manualClaimRaw(a, false)]);
      const outcomes = [auto.row?.outcome, manual];
      expect(outcomes.filter((o) => o === "claimed")).toHaveLength(1);
      expect((await counts(a)).invitations).toBe(1);
      expect((await counts(a)).sends).toBe(1);
    });

    test("the retry limit holds under concurrency: a retry after a failure is claimed once, and nothing after the third failure", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const ageFailures = () =>
        db.query(
          `update public.belehrung_invitation_sends s set finalized_at = now() - interval '5 hours'
             from public.belehrung_invitations i, public.belehrung_cycles c
            where s.invitation_id = i.id and i.cycle_id = c.id and c.applicant_id = $1`,
          [a],
        );
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const racers = await Promise.all(Array.from({ length: 5 }, (_, i) => jobClaim(a, attempt, i === 0 ? undefined : `racer-${attempt}-${i}-${randomUUID()}`)));
        const claimed = racers.filter((r) => r.row?.outcome === "claimed");
        expect(claimed).toHaveLength(1);
        await client.rpc("belehrung_job_finalize_send", {
          p_send_id: claimed[0].row?.send_id,
          p_outcome: "failed",
          p_provider_message_id: null,
          p_error_code: "PROVIDER_REJECTED",
        });
        await ageFailures();
      }
      // The limit is reached: concurrent runs get nothing, and nothing new is created.
      const after = await Promise.all(Array.from({ length: 5 }, (_, i) => jobClaim(a, 4, `late-${i}-${randomUUID()}`)));
      expect(after.every((r) => r.row?.outcome === "not_due")).toBe(true);
      expect(await due(a)).toEqual([]);
      expect(await counts(a)).toEqual({ cycles: 1, invitations: 3, sends: 3 });
      expect(await exceptionReason(a)).toBe("send_failed_exhausted");
    });

    test("concurrent confirmed and unconfirmed manual claims for a historical applicant: only the confirmed one can win", async () => {
      const a = await applicant({ exports: [["success", HOURS(5)]] });
      await goLive();
      const outcomes = await Promise.all([
        manualClaimRaw(a, false),
        manualClaimRaw(a, true),
        manualClaimRaw(a, false),
        manualClaimRaw(a, true),
      ]);
      // Serialized per applicant: exactly one claim wins, and it is never an unconfirmed one. An unconfirmed claim
      // is refused either as unconfirmed or (arriving after the winner) as in flight; nothing else.
      expect(outcomes.filter((o) => o === "claimed")).toHaveLength(1);
      expect([outcomes[0], outcomes[2]].every((o) => o === "historical_unconfirmed" || o === "in_flight")).toBe(true);
      expect([outcomes[1], outcomes[3]].filter((o) => o === "claimed")).toHaveLength(1);
      expect(await counts(a)).toEqual({ cycles: 1, invitations: 1, sends: 1 });
      const { rows } = await db.query(
        `select i.historical_confirmed from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [a],
      );
      expect(rows).toEqual([{ historical_confirmed: true }]);
    });
  });

  describe("manual invitations of historical applicants", () => {
    async function manualClaim(applicantId: string, kind: "initial" | "resend", confirmed?: boolean) {
      const result = await client.rpc("office_claim_belehrung_invitation", {
        p_applicant_id: applicantId,
        p_office_user_id: officeUserId,
        p_office_branch: "Frankfurt",
        p_kind: kind,
        p_token_hash: token(),
        p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        p_request_key: randomUUID(),
        p_cooldown_seconds: 0,
        p_hourly_limit: 1000,
        ...(confirmed === undefined ? {} : { p_historical_confirmed: confirmed }),
      });
      return { error: result.error, row: (result.data as Claim[] | null)?.[0] };
    }

    test("a historical first invitation needs the explicit confirmation and creates nothing without it", async () => {
      const a = await applicant({ exports: [["success", HOURS(5)]] });
      await goLive();
      expect((await manualClaim(a, "initial")).row?.outcome).toBe("historical_unconfirmed");
      expect((await manualClaim(a, "initial", false)).row?.outcome).toBe("historical_unconfirmed");
      const { rows } = await db.query(`select count(*)::int as n from public.belehrung_cycles where applicant_id = $1`, [a]);
      expect(rows[0].n).toBe(0);
    });

    test("with the confirmation it is an ordinary claim: duplicate prevention and the audit flag apply", async () => {
      const a = await applicant({ exports: [["success", HOURS(5)]] });
      await goLive();
      expect((await manualClaim(a, "initial", true)).row?.outcome).toBe("claimed");
      expect((await manualClaim(a, "initial", true)).row?.outcome).toBe("in_flight");
      const { rows } = await db.query(
        `select i.trigger, i.historical_confirmed from public.belehrung_invitations i
           join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [a],
      );
      expect(rows).toEqual([{ trigger: "manual", historical_confirmed: true }]);
    });

    test("a new applicant needs no confirmation and the audit flag stays false", async () => {
      const a = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      expect((await manualClaim(a, "initial")).row?.outcome).toBe("claimed");
      const { rows } = await db.query(
        `select i.historical_confirmed from public.belehrung_invitations i
           join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [a],
      );
      expect(rows[0].historical_confirmed).toBe(false);
    });

    test("before any cutoff exists everybody is historical, and a wrong branch is still refused", async () => {
      await setSettings({ cutoff: null, enabled: false, live: true });
      const a = await applicant({ exports: [["success", "now()"]] });
      expect((await manualClaim(a, "initial")).row?.outcome).toBe("historical_unconfirmed");
      const foreign = await client.rpc("office_claim_belehrung_invitation", {
        p_applicant_id: a,
        p_office_user_id: otherBranchUserId,
        p_office_branch: "Hannover",
        p_kind: "initial",
        p_token_hash: token(),
        p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
        p_request_key: randomUUID(),
        p_cooldown_seconds: 0,
        p_hourly_limit: 1000,
        p_historical_confirmed: true,
      });
      expect(foreign.error?.code).toBe("P0002");
    });

    test("the target review and the list report the historical marker", async () => {
      const historical = await applicant({ exports: [["success", HOURS(5)]] });
      const fresh = await applicant({ exports: [["success", "now()"]] });
      await goLive();
      const targets = await client.rpc("office_get_belehrung_invitation_targets", {
        p_applicant_ids: [historical, fresh],
        p_office_user_id: officeUserId,
        p_office_branch: "Frankfurt",
      });
      expect(targets.error).toBeNull();
      const byId = new Map((targets.data as { applicant_id: string; is_historical: boolean }[]).map((t) => [t.applicant_id, t.is_historical]));
      expect(byId.get(historical)).toBe(true);
      expect(byId.get(fresh)).toBe(false);

      const list = await client.rpc("office_list_belehrungen", {
        p_view: "exportiert",
        p_page: 1,
        p_page_size: 100,
        p_office_branch: "Frankfurt",
      });
      expect(list.error).toBeNull();
      const items = (list.data as { items: { applicant_id: string; is_historical: boolean }[] }[])[0].items;
      expect(items.find((i) => i.applicant_id === historical)?.is_historical).toBe(true);
      expect(items.find((i) => i.applicant_id === fresh)?.is_historical).toBe(false);
    });

    test("a repeat of an existing invitation (resend) needs no new confirmation", async () => {
      const a = await applicant({ exports: [["success", HOURS(5)]] });
      await goLive();
      expect((await manualClaim(a, "initial", true)).row?.outcome).toBe("claimed");
      const first = await db.query(
        `select s.id from public.belehrung_invitation_sends s join public.belehrung_invitations i on i.id = s.invitation_id
           join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [a],
      );
      await client.rpc("office_finalize_belehrung_send", {
        p_send_id: first.rows[0].id,
        p_office_user_id: officeUserId,
        p_outcome: "sent",
        p_provider_message_id: "m1",
        p_error_code: null,
      });
      expect((await manualClaim(a, "resend")).row?.outcome).toBe("claimed");
    });
  });
});
