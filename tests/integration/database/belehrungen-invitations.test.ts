import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Only Mannheim is mapped to a Zvoove office in the schema. This file maps a
// test-only office to Frankfurt for its own duration (see exportedApplicant).
const FRANKFURT_ZVOOVE_OFFICE = 910101;

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Claim = {
  outcome: string;
  send_id: string | null;
  recipient_email: string | null;
  first_name: string | null;
  expires_at: string | null;
  retry_after_seconds: number | null;
};

function newToken() {
  const raw = randomBytes(32).toString("base64url");
  return { raw, hash: createHash("sha256").update(raw).digest("hex") };
}

describe.skipIf(!hasIsolatedTestEnvironment)("Belehrungen manual invitations (B2)", () => {
  let client: SupabaseClient;
  let anonClient: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let otherBranchUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anonClient = createTestAnonClient();
    dbPool = createTestDatabasePool();
    await dbPool.query(
      `insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Frankfurt') on conflict do nothing`,
      [FRANKFURT_ZVOOVE_OFFICE],
    );
    officeUserId = (
      await ensureTestOfficeUser(client, {
        email: officeEmail,
        password: "Test-Password-1!",
        fullName: "Einladung Tester",
        branch: "Frankfurt",
      })
    ).userId;
    otherBranchUserId = (
      await ensureTestOfficeUser(client, {
        email: otherEmail,
        password: "Test-Password-1!",
        fullName: "Anderer Standort",
        branch: "Hannover",
      })
    ).userId;
  });

  afterEach(async () => {
    await dbPool.query(`update public.belehrung_settings set live_sending_enabled = false`);
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await dbPool.query(`delete from public.belehrung_invitation_events where applicant_id = any($1::uuid[])`, [ids]);
      await dbPool.query(`delete from public.belehrung_invitation_emails where applicant_id = any($1::uuid[])`, [ids]);
      await dbPool.query(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [ids]);
    }
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await dbPool.query(`update public.belehrung_settings set live_sending_enabled = false`);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [FRANKFURT_ZVOOVE_OFFICE]);
    await dbPool.end();
  });

  function enableLive() {
    return dbPool.query(`update public.belehrung_settings set live_sending_enabled = true`);
  }

  /**
   * An applicant with confirmed full-scope Zvoove export evidence, built
   * WITHOUT the document/storage pipeline (irrelevant to invitations): a
   * profile in Frankfurt (a branch no other integration file uses, so this
   * file's employees cannot disturb the Mannheim count assertions of the B1
   * suite — test files run in parallel against one database), a link and a
   * finished 'success' attempt, exactly the evidence B1 reads.
   */
  async function exportedApplicant(): Promise<{ applicantId: string; email: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Frankfurt" }));
    await dbPool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, 'candidate', '300000001', $3, 'Frankfurt')`,
      [applicantId, `inv-${randomUUID()}`, FRANKFURT_ZVOOVE_OFFICE],
    );
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
       select $1, l.personalnummer, 'candidate', '300000001', $2, 'success', 'full', now()
       from public.zvoove_links l where l.applicant_id = $1`,
      [applicantId, officeUserId],
    );
    const { rows } = await dbPool.query(`select email from public.applicants where id = $1`, [applicantId]);
    return { applicantId, email: rows[0].email as string };
  }

  async function claim(
    applicantId: string,
    kind: "initial" | "resend" | "reminder",
    overrides: { key?: string; cooldown?: number; hourly?: number; userId?: string; branch?: string; historicalConfirmed?: boolean } = {},
  ) {
    const token = newToken();
    const result = await client.rpc("office_claim_belehrung_invitation", {
      p_applicant_id: applicantId,
      p_office_user_id: overrides.userId ?? officeUserId,
      p_office_branch: overrides.branch ?? "Frankfurt",
      p_kind: kind,
      p_token_hash: token.hash,
      p_expires_at: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      p_request_key: overrides.key ?? randomUUID(),
      p_cooldown_seconds: overrides.cooldown ?? 0,
      p_hourly_limit: overrides.hourly ?? 1000,
      // These tests are about the other rules; the historical confirmation has its own suite
      // (belehrung-automatic-initial.test.ts).
      p_historical_confirmed: overrides.historicalConfirmed ?? true,
    });
    if (result.error && !["P0002", "P0004", "P0005"].includes(result.error.code)) {
      throw new Error(`unexpected claim error ${result.error.code}: ${result.error.message}`);
    }
    return { result, token, row: (result.data as Claim[] | null)?.[0] };
  }

  async function finalize(sendId: string, outcome: "sent" | "failed" | "unknown", userId = officeUserId) {
    return expectRpcSuccess(
      await client.rpc("office_finalize_belehrung_send", {
        p_send_id: sendId,
        p_office_user_id: userId,
        p_outcome: outcome,
        p_provider_message_id: outcome === "sent" ? "msg_test" : null,
        p_error_code: outcome === "sent" ? null : "test_error",
      }),
    );
  }

  async function validate(hash: string) {
    return expectRpcSuccess(await client.rpc("belehrung_validate_invitation_token", { p_token_hash: hash }));
  }

  async function counts() {
    const [row] = expectRpcSuccess(
      await client.rpc("office_get_belehrungen_summary", { p_office_branch: "Frankfurt" }),
    ) as Array<Record<string, number | string>>;
    return {
      exportiert: Number(row.count_exportiert),
      geschickt: Number(row.count_geschickt),
      noch_offen: Number(row.count_noch_offen),
      abgegeben: Number(row.count_abgegeben),
    };
  }

  async function sentInitial(applicantId: string) {
    const c = await claim(applicantId, "initial");
    expect(c.row?.outcome).toBe("claimed");
    expect(await finalize(c.row!.send_id!, "sent")).toBe("recorded");
    return c;
  }

  async function events(applicantId: string): Promise<string[]> {
    const { rows } = await dbPool.query(
      `select event_type from public.belehrung_invitation_events where applicant_id = $1 order by created_at, id`,
      [applicantId],
    );
    return rows.map((r) => r.event_type as string);
  }

  async function rowCount(table: string, applicantId: string): Promise<number> {
    const joins: Record<string, string> = {
      cycles: `select count(*) from public.belehrung_cycles where applicant_id = $1`,
      invitations: `select count(*) from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
      sends: `select count(*) from public.belehrung_invitation_sends s join public.belehrung_invitations i on i.id = s.invitation_id join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
    };
    const { rows } = await dbPool.query(joins[table], [applicantId]);
    return Number(rows[0].count);
  }

  describe("safety gates", () => {
    test("a live claim is refused (P0005) while live_sending_enabled is false — the database default", async () => {
      const { applicantId } = await exportedApplicant();
      const { rows } = await dbPool.query(
        `select live_sending_enabled, automatic_invitations_enabled from public.belehrung_settings`,
      );
      expect(rows[0]).toEqual({ live_sending_enabled: false, automatic_invitations_enabled: false });

      const { result } = await claim(applicantId, "initial");
      expectRpcError(result, "P0005");
      expect(await rowCount("cycles", applicantId)).toBe(0);
    });

    test("no role can write the settings, and automatic invitations stay off after every operation", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      await sentInitial(applicantId);

      const update = await client.from("belehrung_settings").update({ live_sending_enabled: true }).eq("singleton", true);
      expect(update.error).not.toBeNull();
      const { rows } = await dbPool.query(
        `select automatic_invitations_enabled, automatic_enabled_at from public.belehrung_settings`,
      );
      expect(rows[0]).toEqual({ automatic_invitations_enabled: false, automatic_enabled_at: null });
    });

    test("anon cannot call any B2 RPC or read any B2 table; service_role can never read tokens", async () => {
      const { applicantId } = await exportedApplicant();
      const rpcs: Array<[string, Record<string, unknown>]> = [
        ["belehrung_validate_invitation_token", { p_token_hash: "0".repeat(64) }],
        ["office_get_belehrung_invitation_state", { p_applicant_id: applicantId, p_office_branch: "Frankfurt" }],
        ["office_correct_belehrung_email", { p_applicant_id: applicantId, p_new_email: "x@example.invalid", p_office_user_id: officeUserId, p_office_branch: "Frankfurt", p_mode: "live" }],
        ["office_finalize_belehrung_send", { p_send_id: randomUUID(), p_office_user_id: officeUserId, p_outcome: "sent", p_provider_message_id: null, p_error_code: null }],
      ];
      for (const [name, args] of rpcs) {
        const { error } = await anonClient.rpc(name, args);
        expect(error, name).not.toBeNull();
      }
      for (const table of [
        "belehrung_invitation_tokens",
        "belehrung_invitation_sends",
        "belehrung_invitation_events",
        "belehrung_invitation_emails",
      ]) {
        expect((await anonClient.from(table).select("*").limit(1)).error, table).not.toBeNull();
      }
      const tokens = await client.from("belehrung_invitation_tokens").select("*").limit(1);
      expect(tokens.error).not.toBeNull();
      const insert = await client
        .from("belehrung_invitation_sends")
        .insert({ invitation_id: randomUUID(), kind: "initial" });
      expect(insert.error).not.toBeNull();
    });
  });

  describe("initial invitation and status transitions", () => {
    test("Exportiert -> Geschickt only after the provider-accepted finalize", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const before = await counts();

      const c = await claim(applicantId, "initial");
      expect(c.row).toMatchObject({ outcome: "claimed" });
      expect(c.row!.recipient_email).toBeTruthy();

      // Claimed (email not yet sent): still Exportiert, link unusable.
      expect(await counts()).toEqual(before);
      expect(await validate(c.token.hash)).toBe("invalid");
      const pending = await dbPool.query(
        `select i.status, c.status as cycle_status from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [applicantId],
      );
      expect(pending.rows[0]).toEqual({ status: "pending", cycle_status: "pending" });

      expect(await finalize(c.row!.send_id!, "sent")).toBe("recorded");
      const after = await counts();
      expect(after.geschickt).toBe(before.geschickt + 1);
      expect(after.noch_offen).toBe(before.noch_offen);
      expect(after.abgegeben).toBe(before.abgegeben);
      expect(await validate(c.token.hash)).toBe("valid");
      expect(await events(applicantId)).toEqual(["invitation_sent"]);
    });

    test("B2 never produces Noch offen or Abgegeben, and refuses to invite into a started/submitted cycle", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      await sentInitial(applicantId);
      const { rows } = await dbPool.query(`select status from public.belehrung_cycles where applicant_id = $1`, [applicantId]);
      expect(rows[0].status).toBe("invited");

      // Simulate B3 having started the cycle: no B2 action may send into it.
      await dbPool.query(
        `update public.belehrung_cycles set status = 'in_progress', folgebelehrung_completed_at = now() where applicant_id = $1`,
        [applicantId],
      );
      for (const kind of ["initial", "resend", "reminder"] as const) {
        expect((await claim(applicantId, kind)).row?.outcome).toBe("not_eligible");
      }
    });

    test("confirmed failure: nothing becomes Geschickt, the link is dead, and a new initial attempt is possible", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const before = await counts();
      const c = await claim(applicantId, "initial");
      expect(await finalize(c.row!.send_id!, "failed")).toBe("recorded");

      expect(await counts()).toEqual(before);
      expect(await validate(c.token.hash)).toBe("invalid");
      expect(await events(applicantId)).toEqual(["delivery_failed"]);

      const retry = await claim(applicantId, "initial");
      expect(retry.row?.outcome).toBe("claimed");
      expect(await rowCount("invitations", applicantId)).toBe(2);
    });

    test("unknown outcome: not Geschickt, link unusable, no automatic retry; Office may resend explicitly", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const before = await counts();
      const c = await claim(applicantId, "initial");
      expect(await finalize(c.row!.send_id!, "unknown")).toBe("recorded");

      expect(await counts()).toEqual(before);
      expect(await validate(c.token.hash)).toBe("invalid");
      expect(await events(applicantId)).toEqual(["delivery_unknown"]);
      // An initial invitation is not possible again (an unconfirmed one exists) ...
      expect((await claim(applicantId, "initial")).row?.outcome).toBe("already_invited");
      // ... a reminder needs a CONFIRMED invitation ...
      expect((await claim(applicantId, "reminder")).row?.outcome).toBe("not_invited");
      // ... and a possibly-delivered email starts the cooldown, so it cannot be doubled up at once.
      const blocked = await claim(applicantId, "resend", { cooldown: 600 });
      expect(blocked.row?.outcome).toBe("cooldown");
      expect(blocked.row?.retry_after_seconds).toBeGreaterThan(0);

      const resend = await claim(applicantId, "resend", { cooldown: 0 });
      expect(resend.row?.outcome).toBe("claimed");
      expect(await finalize(resend.row!.send_id!, "sent")).toBe("recorded");
      expect((await counts()).geschickt).toBe(before.geschickt + 1);
      expect(await rowCount("invitations", applicantId)).toBe(1);
    });

    describe("P7: Office resolution of unknown sends", () => {
      async function resolve(applicantId: string, sendId: string, resolution: string, opts: { userId?: string; branch?: string } = {}) {
        return client.rpc("office_resolve_belehrung_unknown_send", {
          p_applicant_id: applicantId,
          p_send_id: sendId,
          p_resolution: resolution,
          p_office_user_id: opts.userId ?? officeUserId,
          p_office_branch: opts.branch ?? "Frankfurt",
        });
      }

      test("delivered: activates the link, Geschickt, audit event; second resolve is refused", async () => {
        await enableLive();
        const { applicantId } = await exportedApplicant();
        const before = await counts();
        const c = await claim(applicantId, "initial");
        await finalize(c.row!.send_id!, "unknown");

        const state = expectRpcSuccess(
          await client.rpc("office_get_belehrung_invitation_state", { p_applicant_id: applicantId, p_office_branch: "Frankfurt" }),
        ) as { unknown_sends: { send_id: string; kind: string }[] };
        expect(state.unknown_sends.map((u) => u.send_id)).toEqual([c.row!.send_id]);

        expect(expectRpcSuccess(await resolve(applicantId, c.row!.send_id!, "delivered"))).toBe("delivered");
        expect(await validate(c.token.hash)).toBe("valid");
        expect((await counts()).geschickt).toBe(before.geschickt + 1);
        expect(await events(applicantId)).toEqual(["delivery_unknown", "unknown_resolved_delivered"]);
        const { rows } = await dbPool.query(
          `select status, resolved_by, resolved_at is not null as resolved from public.belehrung_invitation_sends where id = $1`,
          [c.row!.send_id],
        );
        expect(rows[0]).toEqual({ status: "sent", resolved_by: officeUserId, resolved: true });
        expect(expectRpcSuccess(await resolve(applicantId, c.row!.send_id!, "delivered"))).toBe("not_unknown");
        expect(expectRpcSuccess(await resolve(applicantId, c.row!.send_id!, "not_delivered"))).toBe("not_unknown");
        const after = expectRpcSuccess(
          await client.rpc("office_get_belehrung_invitation_state", { p_applicant_id: applicantId, p_office_branch: "Frankfurt" }),
        ) as { unknown_sends: unknown[] };
        expect(after.unknown_sends).toEqual([]);
      });

      test("not_delivered: link stays dead, initial invitation fails and the cycle is freed", async () => {
        await enableLive();
        const { applicantId } = await exportedApplicant();
        const before = await counts();
        const c = await claim(applicantId, "initial");
        await finalize(c.row!.send_id!, "unknown");

        expect(expectRpcSuccess(await resolve(applicantId, c.row!.send_id!, "not_delivered"))).toBe("not_delivered");
        expect(await validate(c.token.hash)).toBe("invalid");
        expect(await counts()).toEqual(before);
        expect(await events(applicantId)).toEqual(["delivery_unknown", "unknown_resolved_not_delivered"]);
        expect((await claim(applicantId, "initial")).row?.outcome).toBe("claimed");
      });

      test("invalid resolution, foreign branch and a non-unknown send are refused", async () => {
        await enableLive();
        const { applicantId } = await exportedApplicant();
        const c = await claim(applicantId, "initial");
        await finalize(c.row!.send_id!, "sent");
        expectRpcError(await resolve(applicantId, c.row!.send_id!, "retry"), "P0004");
        expectRpcError(await resolve(applicantId, c.row!.send_id!, "delivered", { userId: otherBranchUserId, branch: "Hannover" }), "P0002");
        expect(expectRpcSuccess(await resolve(applicantId, c.row!.send_id!, "delivered"))).toBe("not_unknown");
      });

      test("an email correction that revoked the link keeps it dead even when resolved as delivered", async () => {
        await enableLive();
        const { applicantId } = await exportedApplicant();
        const c = await claim(applicantId, "initial");
        await finalize(c.row!.send_id!, "unknown");
        expectRpcSuccess(
          await client.rpc("office_correct_belehrung_email", {
            p_applicant_id: applicantId,
            p_new_email: `fix-${randomUUID()}@example.com`,
            p_office_user_id: officeUserId,
            p_office_branch: "Frankfurt",
            p_mode: "live",
          }),
        );
        expect(expectRpcSuccess(await resolve(applicantId, c.row!.send_id!, "delivered"))).toBe("link_revoked");
        expect(await validate(c.token.hash)).toBe("invalid");
      });

      test("the RPC is not executable by anon", async () => {
        const result = await anonClient.rpc("office_resolve_belehrung_unknown_send", {
          p_applicant_id: randomUUID(),
          p_send_id: randomUUID(),
          p_resolution: "delivered",
          p_office_user_id: randomUUID(),
          p_office_branch: "Frankfurt",
        });
        expect(result.error).not.toBeNull();
      });
    });

    test("a claim whose process died expires to UNKNOWN (never failed, never sent)", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const c = await claim(applicantId, "initial");
      await dbPool.query(`update public.belehrung_invitation_sends set created_at = now() - interval '11 minutes' where id = $1`, [
        c.row!.send_id,
      ]);
      const next = await claim(applicantId, "resend");
      expect(next.row?.outcome).toBe("claimed");
      const { rows } = await dbPool.query(`select status, error_code from public.belehrung_invitation_sends where id = $1`, [
        c.row!.send_id,
      ]);
      expect(rows[0]).toEqual({ status: "unknown", error_code: "claim_expired" });
      expect(await validate(c.token.hash)).toBe("invalid");
      // The late finalize of the dead claim is refused.
      expect(await finalize(c.row!.send_id!, "sent")).toBe("not_claimed");
    });
  });

  describe("duplicate prevention and concurrency", () => {
    test("the same request key twice creates one invitation, one send, one token — and reports duplicate_request", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const key = randomUUID();
      const first = await claim(applicantId, "initial", { key });
      const second = await claim(applicantId, "initial", { key });
      expect(first.row?.outcome).toBe("claimed");
      expect(second.row).toMatchObject({ outcome: "duplicate_request", send_id: first.row!.send_id });
      expect(await rowCount("cycles", applicantId)).toBe(1);
      expect(await rowCount("invitations", applicantId)).toBe(1);
      expect(await rowCount("sends", applicantId)).toBe(1);

      // Even after it was sent, replaying the key does nothing.
      await finalize(first.row!.send_id!, "sent");
      expect((await claim(applicantId, "initial", { key })).row?.outcome).toBe("duplicate_request");
      expect(await rowCount("sends", applicantId)).toBe(1);
    });

    test("a request key cannot be replayed against another employee", async () => {
      await enableLive();
      const a = await exportedApplicant();
      const b = await exportedApplicant();
      const key = randomUUID();
      await claim(a.applicantId, "initial", { key });
      expectRpcError((await claim(b.applicantId, "initial", { key })).result, "P0004");
    });

    test("concurrent claims for one employee: exactly one wins, one cycle, one invitation, one send", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const results = await Promise.all(Array.from({ length: 8 }, () => claim(applicantId, "initial")));
      const outcomes = results.map((r) => r.row?.outcome);
      expect(outcomes.filter((o) => o === "claimed")).toHaveLength(1);
      expect(outcomes.filter((o) => o !== "claimed").every((o) => o === "in_flight" || o === "already_invited")).toBe(true);
      expect(await rowCount("cycles", applicantId)).toBe(1);
      expect(await rowCount("invitations", applicantId)).toBe(1);
      expect(await rowCount("sends", applicantId)).toBe(1);
    });

    test("concurrent claims with the SAME key: one claim, the rest duplicate_request", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const key = randomUUID();
      const results = await Promise.all(Array.from({ length: 6 }, () => claim(applicantId, "initial", { key })));
      const outcomes = results.map((r) => r.row?.outcome);
      expect(outcomes.filter((o) => o === "claimed")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "duplicate_request")).toHaveLength(5);
      expect(await rowCount("sends", applicantId)).toBe(1);
    });

    test("the database itself forbids a second live invitation and a second in-flight send", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const c = await claim(applicantId, "initial");
      const { rows } = await dbPool.query(
        `select i.id as invitation_id, i.cycle_id from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [applicantId],
      );
      await expect(
        dbPool.query(`insert into public.belehrung_invitations (cycle_id, status, trigger) values ($1, 'pending', 'manual')`, [rows[0].cycle_id]),
      ).rejects.toMatchObject({ code: "23505" });
      await expect(
        dbPool.query(`insert into public.belehrung_invitation_sends (invitation_id, kind, status) values ($1, 'resend', 'claimed')`, [rows[0].invitation_id]),
      ).rejects.toMatchObject({ code: "23505" });
      expect(c.row?.outcome).toBe("claimed");
    });

    test("hourly rate limit per Office user", async () => {
      await enableLive();
      const a = await exportedApplicant();
      const b = await exportedApplicant();
      expect((await claim(a.applicantId, "initial", { hourly: 1 })).row?.outcome).toBe("claimed");
      expect((await claim(b.applicantId, "initial", { hourly: 1 })).row?.outcome).toBe("rate_limited");
      expect(await rowCount("cycles", b.applicantId)).toBe(0);
    });
  });

  describe("resend and reminder", () => {
    test("resend keeps the old link usable until the replacement is accepted, then swaps atomically", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const initial = await sentInitial(applicantId);

      const resend = await claim(applicantId, "resend");
      expect(resend.row?.outcome).toBe("claimed");
      expect(await validate(initial.token.hash)).toBe("valid"); // replacement only prepared
      expect(await validate(resend.token.hash)).toBe("invalid"); // not accepted yet

      expect(await finalize(resend.row!.send_id!, "sent")).toBe("recorded");
      expect(await validate(initial.token.hash)).toBe("invalid");
      expect(await validate(resend.token.hash)).toBe("valid");
      const active = await dbPool.query(
        `select count(*) from public.belehrung_invitation_tokens where state = 'active' and invitation_id = (select i.id from public.belehrung_invitations i join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1)`,
        [applicantId],
      );
      expect(Number(active.rows[0].count)).toBe(1);
      expect(await events(applicantId)).toEqual(["invitation_sent", "resend_sent"]);
      expect(await rowCount("invitations", applicantId)).toBe(1);
    });

    test("a FAILED resend leaves the old link valid and does not start the cooldown", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const initial = await sentInitial(applicantId);
      await dbPool.query(`update public.belehrung_invitation_sends set finalized_at = now() - interval '20 minutes'`);

      const failing = await claim(applicantId, "resend", { cooldown: 600 });
      expect(failing.row?.outcome).toBe("claimed");
      await finalize(failing.row!.send_id!, "failed");
      expect(await validate(initial.token.hash)).toBe("valid");
      expect(await validate(failing.token.hash)).toBe("invalid");

      const again = await claim(applicantId, "resend", { cooldown: 600 });
      expect(again.row?.outcome).toBe("claimed");
      expect(await events(applicantId)).toEqual(["invitation_sent", "delivery_failed"]);
    });

    test("cooldown after an accepted send is enforced and reports the remaining time", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      await sentInitial(applicantId);

      const reminder = await claim(applicantId, "reminder", { cooldown: 600 });
      expect(reminder.row?.outcome).toBe("cooldown");
      expect(reminder.row!.retry_after_seconds).toBeGreaterThan(540);
      expect(reminder.row!.retry_after_seconds).toBeLessThanOrEqual(600);

      await dbPool.query(`update public.belehrung_invitation_sends set finalized_at = now() - interval '11 minutes'`);
      expect((await claim(applicantId, "reminder", { cooldown: 600 })).row?.outcome).toBe("claimed");
    });

    test("reminder requires a confirmed invitation and records reminder_sent", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      expect((await claim(applicantId, "reminder")).row?.outcome).toBe("not_invited");
      expect((await claim(applicantId, "resend")).row?.outcome).toBe("not_invited");
      expect(await rowCount("cycles", applicantId)).toBe(0);

      const initial = await sentInitial(applicantId);
      const reminder = await claim(applicantId, "reminder");
      expect(await finalize(reminder.row!.send_id!, "sent")).toBe("recorded");
      expect(await validate(initial.token.hash)).toBe("invalid");
      expect(await validate(reminder.token.hash)).toBe("valid");
      expect(await events(applicantId)).toEqual(["invitation_sent", "reminder_sent"]);
    });

    test("finalize is fenced: only the claiming Office user, only once", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const c = await claim(applicantId, "initial");
      expect(await finalize(c.row!.send_id!, "sent", otherBranchUserId)).toBe("not_claimed");
      expect(await finalize(c.row!.send_id!, "sent")).toBe("recorded");
      expect(await finalize(c.row!.send_id!, "failed")).toBe("not_claimed");
    });

    test("expiry: an expired link validates as expired, never valid", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const c = await sentInitial(applicantId);
      // Scoped to this link: files run in parallel against one database and an unscoped update ended every other file's sessions.
      await dbPool.query(`update public.belehrung_invitation_tokens set expires_at = now() - interval '1 minute' where token_hash = $1`, [c.token.hash]);
      expect(await validate(c.token.hash)).toBe("expired");
      expect(await validate("f".repeat(64))).toBe("invalid");
      expect(await validate("not-a-hash")).toBe("invalid");
    });
  });

  describe("email correction", () => {
    test("stores the invitation address apart from the original, records who/when, and touches nothing else", async () => {
      await enableLive();
      const { applicantId, email } = await exportedApplicant();
      const corrected = `korrigiert-${randomUUID()}@example.invalid`;

      const [row] = expectRpcSuccess(
        await client.rpc("office_correct_belehrung_email", {
          p_applicant_id: applicantId,
          p_new_email: `  ${corrected.toUpperCase()} `,
          p_office_user_id: officeUserId,
          p_office_branch: "Frankfurt",
          p_mode: "live",
        }),
      ) as Array<{ outcome: string; invitation_revoked: boolean }>;
      expect(row).toEqual({ outcome: "corrected", invitation_revoked: false });

      const applicant = await dbPool.query(`select email from public.applicants where id = $1`, [applicantId]);
      expect(applicant.rows[0].email).toBe(email);
      const state = expectRpcSuccess(
        await client.rpc("office_get_belehrung_invitation_state", { p_applicant_id: applicantId, p_office_branch: "Frankfurt" }),
      ) as Record<string, unknown>;
      expect(state).toMatchObject({
        invitation_email: corrected,
        original_email: email.toLowerCase(),
        email_overridden: true,
        email_changed_by_name: "Einladung Tester",
      });
      expect(state.email_changed_at).toBeTruthy();
      expect(await events(applicantId)).toEqual(["email_corrected"]);

      // The next invitation goes to the corrected address.
      expect((await claim(applicantId, "initial")).row?.recipient_email).toBe(corrected);
    });

    test("invalid and unchanged addresses are rejected / no-ops, and nothing is written", async () => {
      const { applicantId, email } = await exportedApplicant();
      const call = async (e: string) =>
        (
          expectRpcSuccess(
            await client.rpc("office_correct_belehrung_email", {
              p_applicant_id: applicantId,
              p_new_email: e,
              p_office_user_id: officeUserId,
              p_office_branch: "Frankfurt",
              p_mode: "preview",
            }),
          ) as Array<{ outcome: string }>
        )[0].outcome;
      for (const bad of ["", "kein-at", "a@b", "a b@c.de", "x".repeat(260) + "@example.invalid"]) {
        expect(await call(bad), bad).toBe("invalid_email");
      }
      expect(await call(email.toUpperCase())).toBe("unchanged");
      expect(await events(applicantId)).toEqual([]);
      const { rows } = await dbPool.query(`select count(*) from public.belehrung_invitation_emails where applicant_id = $1`, [applicantId]);
      expect(Number(rows[0].count)).toBe(0);
    });

    test("REVOCATION: a sent invitation's links die immediately, the employee returns to Exportiert, and a fresh invitation is required", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const before = await counts();
      const initial = await sentInitial(applicantId);
      expect((await counts()).geschickt).toBe(before.geschickt + 1);

      const [row] = expectRpcSuccess(
        await client.rpc("office_correct_belehrung_email", {
          p_applicant_id: applicantId,
          p_new_email: "neu@example.invalid",
          p_office_user_id: officeUserId,
          p_office_branch: "Frankfurt",
          p_mode: "live",
        }),
      ) as Array<{ outcome: string; invitation_revoked: boolean }>;
      expect(row).toEqual({ outcome: "corrected", invitation_revoked: true });

      expect(await validate(initial.token.hash)).toBe("invalid");
      expect(await counts()).toEqual(before);
      expect(await events(applicantId)).toEqual(["invitation_sent", "email_corrected", "invitation_revoked"]);
      // No resend/reminder on a revoked invitation; a new initial is the way forward.
      expect((await claim(applicantId, "resend")).row?.outcome).toBe("not_invited");
      expect((await claim(applicantId, "reminder")).row?.outcome).toBe("not_invited");
      const fresh = await claim(applicantId, "initial");
      expect(fresh.row).toMatchObject({ outcome: "claimed", recipient_email: "neu@example.invalid" });
      await finalize(fresh.row!.send_id!, "sent");
      expect(await validate(fresh.token.hash)).toBe("valid");
      expect(await validate(initial.token.hash)).toBe("invalid");
      // The cycle was reused, not duplicated.
      expect(await rowCount("cycles", applicantId)).toBe(1);
    });

    test("an unconfirmed (prepared) link is revoked too, and a correction is refused while a send is in flight", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const c = await claim(applicantId, "initial");
      const attempt = async () =>
        (
          expectRpcSuccess(
            await client.rpc("office_correct_belehrung_email", {
              p_applicant_id: applicantId,
              p_new_email: "neu@example.invalid",
              p_office_user_id: officeUserId,
              p_office_branch: "Frankfurt",
              p_mode: "live",
            }),
          ) as Array<{ outcome: string }>
        )[0].outcome;
      expect(await attempt()).toBe("in_flight");

      await finalize(c.row!.send_id!, "unknown");
      expect(await attempt()).toBe("corrected");
      const { rows } = await dbPool.query(`select state from public.belehrung_invitation_tokens where token_hash = $1`, [c.token.hash]);
      expect(rows[0].state).toBe("revoked");
    });
  });

  describe("authorization and data exposure", () => {
    test("unknown user, other branch and non-exported applicants are all the same P0002", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      expectRpcError((await claim(applicantId, "initial", { userId: otherBranchUserId })).result, "P0002");
      expectRpcError((await claim(applicantId, "initial", { userId: randomUUID() })).result, "P0002");
      expectRpcError((await claim(applicantId, "initial", { branch: "Hannover", userId: otherBranchUserId })).result, "P0002");
      const { applicantId: notExported } = await createSyntheticApplicant(client);
      tracker.track(notExported);
      expectRpcError((await claim(notExported, "initial")).result, "P0002");
      expectRpcError(
        await client.rpc("office_get_belehrung_invitation_state", { p_applicant_id: applicantId, p_office_branch: "Hannover" }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("office_record_belehrung_invitation_preview", {
          p_applicant_id: applicantId,
          p_office_user_id: otherBranchUserId,
          p_office_branch: "Frankfurt",
          p_kind: "initial",
        }),
        "P0002",
      );
      expect(await rowCount("cycles", applicantId)).toBe(0);
    });

    test("targets: eligible vs. missing / invalid email vs. already invited; foreign and unknown ids are omitted", async () => {
      await enableLive();
      const ok = await exportedApplicant();
      const noMail = await exportedApplicant();
      const badMail = await exportedApplicant();
      const invited = await exportedApplicant();
      await sentInitial(invited.applicantId);
      // Data problems on the applicant record: blank and malformed addresses.
      await dbPool.query(`update public.applicants set email = '   ' where id = $1`, [noMail.applicantId]);
      await dbPool.query(`update public.applicants set email = 'kaputt' where id = $1`, [badMail.applicantId]);
      const rows = expectRpcSuccess(
        await client.rpc("office_get_belehrung_invitation_targets", {
          p_applicant_ids: [ok.applicantId, noMail.applicantId, badMail.applicantId, invited.applicantId, randomUUID()],
          p_office_user_id: officeUserId,
          p_office_branch: "Frankfurt",
        }),
      ) as Array<{ applicant_id: string; eligibility: string }>;
      const byId = Object.fromEntries(rows.map((r) => [r.applicant_id, r.eligibility]));
      expect(rows).toHaveLength(4);
      expect(byId[ok.applicantId]).toBe("ok");
      expect(byId[invited.applicantId]).toBe("already_invited");
      expect(byId[noMail.applicantId]).toBe("missing_email");
      expect(byId[badMail.applicantId]).toBe("invalid_email");
      // ... and a live claim for them writes nothing.
      expect((await claim(noMail.applicantId, "initial")).row?.outcome).toBe("missing_email");
      expect((await claim(badMail.applicantId, "initial")).row?.outcome).toBe("invalid_email");
      expect(await rowCount("cycles", noMail.applicantId)).toBe(0);
      expect(await rowCount("cycles", badMail.applicantId)).toBe(0);

      expectRpcError(
        await client.rpc("office_get_belehrung_invitation_targets", {
          p_applicant_ids: [ok.applicantId],
          p_office_user_id: otherBranchUserId,
          p_office_branch: "Frankfurt",
        }),
        "P0002",
      );
      const otherView = expectRpcSuccess(
        await client.rpc("office_get_belehrung_invitation_targets", {
          p_applicant_ids: [ok.applicantId],
          p_office_user_id: otherBranchUserId,
          p_office_branch: "Hannover",
        }),
      ) as unknown[];
      expect(otherView).toEqual([]);
      expectRpcError(
        await client.rpc("office_get_belehrung_invitation_targets", {
          p_applicant_ids: Array.from({ length: 101 }, () => randomUUID()),
          p_office_user_id: officeUserId,
          p_office_branch: "Frankfurt",
        }),
        "P0004",
      );
    });

    test("the invitation-email override table refuses malformed and non-normalized addresses", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      await expect(
        dbPool.query(`insert into public.belehrung_invitation_emails (applicant_id, email) values ($1, 'kaputt')`, [applicantId]),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        dbPool.query(`insert into public.belehrung_invitation_emails (applicant_id, email) values ($1, 'Gross@Example.invalid')`, [applicantId]),
      ).rejects.toMatchObject({ code: "23514" });
    });

    test("tokens: only a 64-hex hash is stored, never the raw token; events and state carry no token, hash, address or provider id", async () => {
      await enableLive();
      const { applicantId } = await exportedApplicant();
      const c = await sentInitial(applicantId);

      const { rows } = await dbPool.query(
        `select token_hash from public.belehrung_invitation_tokens t join public.belehrung_invitations i on i.id = t.invitation_id join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [applicantId],
      );
      expect(rows).toEqual([{ token_hash: c.token.hash }]);
      expect(c.token.hash).toMatch(/^[0-9a-f]{64}$/);

      const dump = await dbPool.query(
        `select to_jsonb(t)::text as j from public.belehrung_invitation_tokens t
         union all select to_jsonb(s)::text from public.belehrung_invitation_sends s
         union all select to_jsonb(e)::text from public.belehrung_invitation_events e where e.applicant_id = $1`,
        [applicantId],
      );
      expect(dump.rows.some((r) => (r.j as string).includes(c.token.raw))).toBe(false);

      const eventColumns = await dbPool.query(
        `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'belehrung_invitation_events'`,
      );
      const names = eventColumns.rows.map((r) => r.column_name as string);
      expect(names.some((n) => /token|email|hash|message/.test(n))).toBe(false);

      const state = JSON.stringify(
        expectRpcSuccess(await client.rpc("office_get_belehrung_invitation_state", { p_applicant_id: applicantId, p_office_branch: "Frankfurt" })),
      );
      expect(state).not.toContain(c.token.raw);
      expect(state).not.toContain(c.token.hash);
      expect(state).not.toContain("msg_test");
    });
  });

  describe("preview mode RPC", () => {
    test("records only an event: no cycle, invitation, send or token, and no status change", async () => {
      const { applicantId } = await exportedApplicant();
      const before = await counts();
      const [row] = expectRpcSuccess(
        await client.rpc("office_record_belehrung_invitation_preview", {
          p_applicant_id: applicantId,
          p_office_user_id: officeUserId,
          p_office_branch: "Frankfurt",
          p_kind: "initial",
        }),
      ) as Array<{ outcome: string; recipient_email: string }>;
      expect(row.outcome).toBe("ok");
      expect(await counts()).toEqual(before);
      expect(await rowCount("cycles", applicantId)).toBe(0);
      expect(await rowCount("invitations", applicantId)).toBe(0);
      expect(await rowCount("sends", applicantId)).toBe(0);
      // Scoped to this employee: test files run in parallel against one database.
      const tokens = await dbPool.query(
        `select count(*) from public.belehrung_invitation_tokens t
         join public.belehrung_invitations i on i.id = t.invitation_id
         join public.belehrung_cycles c on c.id = i.cycle_id where c.applicant_id = $1`,
        [applicantId],
      );
      expect(Number(tokens.rows[0].count)).toBe(0);
      const ev = await dbPool.query(`select event_type, mode, actor_id from public.belehrung_invitation_events where applicant_id = $1`, [applicantId]);
      expect(ev.rows).toEqual([{ event_type: "invitation_prepared", mode: "preview", actor_id: officeUserId }]);
    });
  });
});
