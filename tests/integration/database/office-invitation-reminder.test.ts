import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient, setApplicantStatusForTest } from "../../helpers/database";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Office Einladungs-Erinnerung: office_claim_invitation_reminder and
// office_finalize_invitation_reminder. Every row carries a per-run
// prefix and is removed afterwards.

const MANNHEIM_OFFICE_ID = 100;
const DAY_MS = 86_400_000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type ClaimRow = {
  outcome: string;
  reminder_id: string | null;
  variant: string | null;
  recipient_email: string | null;
  first_name: string | null;
  expires_at: string | null;
};

describe.skipIf(!hasIsolatedTestEnvironment)("office invitation reminder", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const prefix = `ir-${randomUUID().slice(0, 8)}-`;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherOfficeUserId: string;
  const trackedCandidateIds: string[] = [];
  const trackedApplicantIds: string[] = [];
  let counter = 0;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: randomUUID(), fullName: "Erinnerung Office", branch: "Mannheim" })).userId;
    otherOfficeUserId = (await ensureTestOfficeUser(client, { email: otherOfficeEmail, password: randomUUID(), branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    if (trackedCandidateIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [trackedCandidateIds]);
      trackedCandidateIds.length = 0;
    }
    if (trackedApplicantIds.length > 0) {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [trackedApplicantIds]);
      trackedApplicantIds.length = 0;
    }
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherOfficeEmail);
    await dbPool.end();
  });

  /** Real pipeline up to an imported applicant; optionally with a sent invitation (known raw token, given lifetime). */
  async function invited(opts: { send?: boolean; lifetimeMs?: number } = {}) {
    counter += 1;
    const resourceId = `${prefix}${counter}`;
    const discovered = expectRpcSuccess(
      await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
    ) as { id: string }[];
    const inboundId = discovered[0].id;
    trackedCandidateIds.push(inboundId);
    const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as { claim_token: string }[];
    const email = `ir-${randomUUID()}@example.invalid`;
    const importRows = expectRpcSuccess(
      await client.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: MANNHEIM_OFFICE_ID,
        p_first_name: "Erika",
        p_last_name: `Erinner${prefix}`,
        p_email: email,
        p_phone: null,
        p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
        p_personalnummer_source: "candidate_id",
      }),
    ) as { applicant_id: string }[];
    const applicantId = importRows[0].applicant_id;
    trackedApplicantIds.push(applicantId);
    await dbPool.query(
      `insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
       values ($1, $2, 'pending') on conflict (zvoove_inbound_candidate_id) do nothing`,
      [inboundId, applicantId],
    );
    const invitationId = (
      await dbPool.query<{ id: string }>("select id from public.applicant_invitations where zvoove_inbound_candidate_id = $1", [inboundId])
    ).rows[0].id;
    let rawToken: string | null = null;
    let originalExpiry: string | null = null;
    if (opts.send) {
      rawToken = randomUUID();
      const expires = new Date(Date.now() + (opts.lifetimeMs ?? 3 * DAY_MS));
      originalExpiry = expires.toISOString();
      const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as { claim_token: string }[];
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitationId,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: sha256(rawToken),
          p_expires_at: originalExpiry,
        }),
      ) as { attempt_id: string }[];
      expectRpcSuccess(
        await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: claimed[0].claim_token,
          p_status: "sent",
          p_error_code: null,
        }),
      );
    }
    return { inboundId, applicantId, invitationId, email, rawToken, originalExpiry };
  }

  async function claim(inboundId: string, opts: { userId?: string; branch?: string; hash?: string; expiresAt?: Date } = {}) {
    return client.rpc("office_claim_invitation_reminder", {
      p_inbound_candidate_id: inboundId,
      p_office_user_id: opts.userId ?? officeUserId,
      p_office_branch: opts.branch ?? "Mannheim",
      p_token_hash: opts.hash ?? sha256(randomUUID()),
      p_fresh_expires_at: (opts.expiresAt ?? new Date(Date.now() + 3 * DAY_MS)).toISOString(),
    });
  }

  async function finalize(reminderId: string, status: "sent" | "failed", userId = officeUserId) {
    return client.rpc("office_finalize_invitation_reminder", {
      p_reminder_id: reminderId,
      p_office_user_id: userId,
      p_status: status,
    });
  }

  async function counts(applicantId: string) {
    const r = await dbPool.query<{ tokens: number; reminders: number; applicants: number }>(
      `select (select count(*)::int from public.applicant_recovery_tokens where applicant_id = $1) as tokens,
              (select count(*)::int from public.applicant_document_reminders where applicant_id = $1) as reminders,
              (select count(*)::int from public.applicants) as applicants`,
      [applicantId],
    );
    return r.rows[0];
  }

  async function consume(rawToken: string) {
    return client.rpc("consume_applicant_recovery_token", {
      p_token_hash: sha256(rawToken),
      p_new_resume_token_id: randomUUID(),
      p_new_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "1"),
    });
  }

  async function tokenRow(hash: string) {
    return (
      await dbPool.query<{ expires_at: Date; consumed_at: Date | null; redirect_target: string | null }>(
        "select expires_at, consumed_at, redirect_target from public.applicant_recovery_tokens where token_hash = $1",
        [hash],
      )
    ).rows[0];
  }

  describe("never started", () => {
    test("valid unused invitation: keeps that invitation's expiry, adds one token, leaves the original usable, creates no applicant", async () => {
      const c = await invited({ send: true });
      const before = await counts(c.applicantId);
      const hash = sha256(randomUUID());

      const [row] = expectRpcSuccess(await claim(c.inboundId, { hash })) as ClaimRow[];

      expect(row.outcome).toBe("claimed");
      expect(row.variant).toBe("start_existing");
      expect(row.recipient_email).toBe(c.email);
      expect(row.first_name).toBe("Erika");
      expect(new Date(row.expires_at as string).getTime()).toBe(new Date(c.originalExpiry as string).getTime());

      const after = await counts(c.applicantId);
      expect(after.applicants).toBe(before.applicants);
      expect(after.tokens).toBe(before.tokens + 1);
      expect(after.reminders).toBe(before.reminders + 1);

      const added = await tokenRow(hash);
      expect(added.redirect_target).toBeNull();
      expect(added.consumed_at).toBeNull();
      // The original invitation link is untouched and still consumable.
      const original = await tokenRow(sha256(c.rawToken as string));
      expect(original.consumed_at).toBeNull();
      expectRpcSuccess(await consume(c.rawToken as string));
    });

    test("a reminder late in the window is capped at the original expiry — it never restarts the 3-day window", async () => {
      const c = await invited({ send: true, lifetimeMs: 15 * 3_600_000 });
      const hash = sha256(randomUUID());

      const [row] = expectRpcSuccess(await claim(c.inboundId, { hash, expiresAt: new Date(Date.now() + 3 * DAY_MS) })) as ClaimRow[];

      expect(row.variant).toBe("start_existing");
      const stored = await tokenRow(hash);
      expect(new Date(stored.expires_at).getTime()).toBe(new Date(c.originalExpiry as string).getTime());
      expect(new Date(stored.expires_at).getTime()).toBeLessThan(Date.now() + DAY_MS);
    });

    test("expired unused invitation: a fresh token with the requested 3-day expiry, still no duplicate applicant", async () => {
      const c = await invited({ send: true });
      await dbPool.query(
        "update public.applicant_recovery_tokens set created_at = now() - interval '4 days', expires_at = now() - interval '1 day' where token_hash = $1",
        [sha256(c.rawToken as string)],
      );
      const before = await counts(c.applicantId);
      const fresh = new Date(Date.now() + 3 * DAY_MS);
      const hash = sha256(randomUUID());

      const [row] = expectRpcSuccess(await claim(c.inboundId, { hash, expiresAt: fresh })) as ClaimRow[];

      expect(row.outcome).toBe("claimed");
      expect(row.variant).toBe("start_fresh");
      expect(new Date(row.expires_at as string).getTime()).toBe(fresh.getTime());
      expect((await counts(c.applicantId)).applicants).toBe(before.applicants);
      // The expired original stays expired — consuming it fails — and the new link works.
      expect((await consume(c.rawToken as string)).error).not.toBeNull();
      const added = await tokenRow(hash);
      expect(added.redirect_target).toBeNull();
      expect(new Date(added.expires_at).getTime()).toBe(fresh.getTime());
    });
  });

  describe("started but not submitted", () => {
    test("link opened (original consumed): Continue variant, new token, original not revived", async () => {
      const c = await invited({ send: true });
      expectRpcSuccess(await consume(c.rawToken as string));
      const fresh = new Date(Date.now() + 3 * DAY_MS);
      const hash = sha256(randomUUID());

      const [row] = expectRpcSuccess(await claim(c.inboundId, { hash, expiresAt: fresh })) as ClaimRow[];

      expect(row.outcome).toBe("claimed");
      expect(row.variant).toBe("continue");
      expect(new Date(row.expires_at as string).getTime()).toBe(fresh.getTime());
      const original = await tokenRow(sha256(c.rawToken as string));
      expect(original.consumed_at).not.toBeNull();
      expect((await consume(c.rawToken as string)).error).not.toBeNull();
    });

    test("progressed past step 1 with an unconsumed Start token left over: still Continue; that Start token is neither reused nor touched", async () => {
      const c = await invited({ send: true });
      await dbPool.query("update public.applicants set current_step = 3 where id = $1", [c.applicantId]);
      const fresh = new Date(Date.now() + 3 * DAY_MS);

      const [row] = expectRpcSuccess(await claim(c.inboundId, { expiresAt: fresh })) as ClaimRow[];

      expect(row.variant).toBe("continue");
      expect(new Date(row.expires_at as string).getTime()).toBe(fresh.getTime());
      expect(new Date(row.expires_at as string).getTime()).not.toBe(new Date(c.originalExpiry as string).getTime());
      expect((await tokenRow(sha256(c.rawToken as string))).consumed_at).toBeNull();
    });

    test("the Continue link goes through the existing consumption: no redirect target, session rotated", async () => {
      const c = await invited({ send: true });
      await dbPool.query("update public.applicants set current_step = 3 where id = $1", [c.applicantId]);
      const raw = randomUUID();
      expectRpcSuccess(await claim(c.inboundId, { hash: sha256(raw) }));

      const consumed = expectRpcSuccess(await consume(raw)) as { status: string; current_step: number; redirect_target: string | null }[];
      expect(consumed[0]).toMatchObject({ status: "in_progress", current_step: 3, redirect_target: null });
    });
  });

  describe("completed / not eligible: nothing is written", () => {
    test.each(["submitted", "completed", "archived"])("applicant %s: rejected, no token, no reminder row", async (status) => {
      const c = await invited({ send: true });
      if (status === "submitted") {
        await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [c.applicantId]);
      } else {
        await setApplicantStatusForTest(dbPool, c.applicantId, status as "completed" | "archived");
      }
      const before = await counts(c.applicantId);

      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];

      expect(row.outcome).toBe("onboarding_completed");
      expect(row.reminder_id).toBeNull();
      expect(await counts(c.applicantId)).toEqual(before);
    });

    test.each(["pending", "failed"])("invitation %s: rejected without writing anything", async (state) => {
      const c = await invited();
      if (state === "failed") {
        await dbPool.query("update public.applicant_invitations set status = 'failed' where id = $1", [c.invitationId]);
      }
      const before = await counts(c.applicantId);

      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];

      expect(row.outcome).toBe("invitation_not_sent");
      expect(await counts(c.applicantId)).toEqual(before);
    });
  });

  describe("branch authorization", () => {
    test("same branch is allowed", async () => {
      const c = await invited({ send: true });
      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expect(row.outcome).toBe("claimed");
    });

    test("another branch's office user is denied, indistinguishable from an unknown candidate, and writes nothing", async () => {
      const c = await invited({ send: true });
      const before = await counts(c.applicantId);

      expectRpcError(await claim(c.inboundId, { userId: otherOfficeUserId, branch: "Hannover" }), "P0002");
      expectRpcError(await claim(randomUUID()), "P0002");
      expect(await counts(c.applicantId)).toEqual(before);
    });

    test("a client cannot claim another branch by pairing a user with a branch it does not belong to", async () => {
      const c = await invited({ send: true });
      expectRpcError(await claim(c.inboundId, { userId: otherOfficeUserId, branch: "Mannheim" }), "P0002");
      expectRpcError(await claim(c.inboundId, { userId: officeUserId, branch: "Hannover" }), "P0002");
    });

    test("anon cannot call either function", async () => {
      const anon = createTestAnonClient();
      expectPermissionDenied(
        await anon.rpc("office_claim_invitation_reminder", {
          p_inbound_candidate_id: randomUUID(),
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
          p_token_hash: sha256("x"),
          p_fresh_expires_at: new Date(Date.now() + DAY_MS).toISOString(),
        }),
      );
      expectPermissionDenied(
        await anon.rpc("office_finalize_invitation_reminder", { p_reminder_id: randomUUID(), p_office_user_id: officeUserId, p_status: "sent" }),
      );
    });
  });

  describe("send outcome and Kommunikationsverlauf", () => {
    test("sent: the row becomes a sent Einladungs-Erinnerung visible in both history RPCs with no documents", async () => {
      const c = await invited({ send: true });
      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];

      // While claimed it is not a sent reminder.
      const claimedHistory = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_applicant_id: c.applicantId, p_office_branch: "Mannheim" }),
      ) as { reminder_type: string; status: string }[];
      expect(claimedHistory.map((r) => [r.reminder_type, r.status])).toEqual([["invitation_reminder", "claimed"]]);

      expect(expectRpcSuccess(await finalize(row.reminder_id as string, "sent"))).toBe(true);

      const perApplicant = expectRpcSuccess(
        await client.rpc("office_get_applicant_document_reminders", { p_applicant_id: c.applicantId, p_office_branch: "Mannheim" }),
      ) as { reminder_type: string; status: string; sent_by_name: string; recipient_email: string; missing_document_types: string[]; sent_at: string | null }[];
      expect(perApplicant).toHaveLength(1);
      expect(perApplicant[0]).toMatchObject({
        reminder_type: "invitation_reminder",
        status: "sent",
        sent_by_name: "Erinnerung Office",
        recipient_email: c.email,
        missing_document_types: [],
      });
      expect(perApplicant[0].sent_at).not.toBeNull();

      const global = expectRpcSuccess(await client.rpc("office_list_document_reminder_history", { p_page: 1, p_page_size: 100, p_office_branch: "Mannheim" })) as {
        items: { applicant_id: string; reminder_type: string; status: string }[];
        total_count: number;
      }[];
      expect(global[0].items.filter((i) => i.applicant_id === c.applicantId).map((i) => [i.reminder_type, i.status])).toEqual([
        ["invitation_reminder", "sent"],
      ]);
      // Other branch's history does not include it.
      const other = expectRpcSuccess(await client.rpc("office_list_document_reminder_history", { p_page: 1, p_page_size: 100, p_office_branch: "Hannover" })) as {
        items: { applicant_id: string }[];
      }[];
      expect(other[0].items.some((i) => i.applicant_id === c.applicantId)).toBe(false);
    });

    test("failed: recorded as failed (never sent), no sent_at, the undelivered token is retired, and finalizing twice is refused", async () => {
      const c = await invited({ send: true });
      const raw = randomUUID();
      const [row] = expectRpcSuccess(await claim(c.inboundId, { hash: sha256(raw) })) as ClaimRow[];

      expect(expectRpcSuccess(await finalize(row.reminder_id as string, "failed"))).toBe(true);

      const stored = (
        await dbPool.query<{ status: string; sent_at: Date | null }>("select status, sent_at from public.applicant_document_reminders where id = $1", [row.reminder_id])
      ).rows[0];
      expect(stored).toEqual({ status: "failed", sent_at: null });
      expect((await consume(raw)).error).not.toBeNull();
      // The original invitation is not affected by a failed reminder.
      expect((await tokenRow(sha256(c.rawToken as string))).consumed_at).toBeNull();
      expect(expectRpcSuccess(await finalize(row.reminder_id as string, "sent"))).toBe(false);
    });

    test("finalize is fenced to the office user that claimed it", async () => {
      const c = await invited({ send: true });
      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expect(expectRpcSuccess(await finalize(row.reminder_id as string, "sent", otherOfficeUserId))).toBe(false);
      expect(expectRpcSuccess(await finalize(row.reminder_id as string, "sent"))).toBe(true);
    });
  });

  describe("double click / concurrency", () => {
    test("a second claim while the first is in flight is refused and writes nothing", async () => {
      const c = await invited({ send: true });
      expectRpcSuccess(await claim(c.inboundId));
      const before = await counts(c.applicantId);

      const [second] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];

      expect(second.outcome).toBe("duplicate");
      expect(await counts(c.applicantId)).toEqual(before);
    });

    test("concurrent claims: exactly one wins", async () => {
      const c = await invited({ send: true });
      const results = await Promise.all([1, 2, 3, 4].map(() => claim(c.inboundId)));
      const outcomes = results.map((r) => (expectRpcSuccess(r) as ClaimRow[])[0].outcome).sort();
      expect(outcomes).toEqual(["claimed", "duplicate", "duplicate", "duplicate"]);
      expect((await counts(c.applicantId)).reminders).toBe(1);
    });

    test("no cooldown: right after a completed reminder (sent or failed) Office can send another immediately", async () => {
      const c = await invited({ send: true });
      const [first] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expectRpcSuccess(await finalize(first.reminder_id as string, "sent"));

      const [second] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expect(second.outcome).toBe("claimed");
      expectRpcSuccess(await finalize(second.reminder_id as string, "failed"));

      const [third] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expect(third.outcome).toBe("claimed");
      expectRpcSuccess(await finalize(third.reminder_id as string, "sent"));

      const sent = (
        await dbPool.query("select 1 from public.applicant_document_reminders where applicant_id = $1 and status = 'sent'", [c.applicantId])
      ).rowCount;
      expect(sent).toBe(2);
    });

    test("a stale in-flight claim (process died) never blocks forever and is shown as failed", async () => {
      const c = await invited({ send: true });
      const [first] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      await dbPool.query("update public.applicant_document_reminders set created_at = now() - interval '11 minutes' where id = $1", [first.reminder_id]);

      const [second] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];

      expect(second.outcome).toBe("claimed");
      const reaped = (await dbPool.query<{ status: string }>("select status from public.applicant_document_reminders where id = $1", [first.reminder_id])).rows[0];
      expect(reaped.status).toBe("failed");
    });
  });

  describe("interplay with the Office email correction", () => {
    async function sendAgain(invitationId: string, rawToken: string) {
      const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as { claim_token: string }[];
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitationId,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: sha256(rawToken),
          p_expires_at: new Date(Date.now() + 3 * DAY_MS).toISOString(),
        }),
      ) as { attempt_id: string }[];
      expectRpcSuccess(
        await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: claimed[0].claim_token,
          p_status: "sent",
          p_error_code: null,
        }),
      );
    }

    test("after a correction the reminder is refused until the corrected address has received its invitation", async () => {
      const c = await invited({ send: true });
      const raw = randomUUID();
      const [first] = expectRpcSuccess(await claim(c.inboundId, { hash: sha256(raw) })) as ClaimRow[];
      expectRpcSuccess(await finalize(first.reminder_id as string, "sent"));
      const corrected = `ir-${randomUUID()}@example.invalid`;

      const result = expectRpcSuccess(
        await client.rpc("office_correct_applicant_email", {
          p_inbound_candidate_id: c.inboundId,
          p_email: `  ${corrected.toUpperCase()} `,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      ) as { outcome: string }[];
      expect(result[0].outcome).toBe("recorded");

      // Old recipient's links are dead and the correction itself added nothing / sent nothing.
      expect((await consume(raw)).error).not.toBeNull();
      expect((await consume(c.rawToken as string)).error).not.toBeNull();
      const afterCorrection = await counts(c.applicantId);

      // Direct server-side attempt: refused, nothing written (no token, no history row).
      const [refused] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expect(refused.outcome).toBe("email_corrected_resend_needed");
      expect(refused.reminder_id).toBeNull();
      expect(await counts(c.applicantId)).toEqual(afterCorrection);
      const sentRows = await dbPool.query("select 1 from public.applicant_document_reminders where applicant_id = $1 and status = 'sent'", [c.applicantId]);
      expect(sentRows.rowCount).toBe(1); // only the pre-correction reminder

      // The existing explicit resend stays available...
      const resendRows = expectRpcSuccess(
        await client.rpc("office_request_zvoove_invitation_resend", {
          p_inbound_candidate_id: c.inboundId,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      ) as { applicant_id: string }[];
      expect(resendRows[0].applicant_id).toBe(c.applicantId);
      // ...and while that invitation is pending, still no reminder.
      expect(((expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[])[0]).outcome).toBe("invitation_not_sent");

      // Successful invitation to the corrected address: reminders are available again, to that address.
      await sendAgain(c.invitationId, randomUUID());
      const [again] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expect(again.outcome).toBe("claimed");
      expect(again.variant).toBe("start_existing");
      expect(again.recipient_email).toBe(corrected);
      expect((await counts(c.applicantId)).applicants).toBe(afterCorrection.applicants);
    });
  });

  describe("automatic reminder is not affected", () => {
    test("an existing automatic reminder row stays byte-identical, and no automatic row is created or blocked", async () => {
      const c = await invited({ send: true });
      await dbPool.query(
        `insert into public.applicant_document_reminders (applicant_id, reminder_type, status, recipient_email, missing_document_types, reminder_category)
         values ($1, 'automatic_reminder', 'sent', $2, array['passport'], 'standard')`,
        [c.applicantId, c.email],
      );
      const snapshot = async () =>
        (await dbPool.query("select * from public.applicant_document_reminders where applicant_id = $1 and reminder_type = 'automatic_reminder'", [c.applicantId])).rows;
      const before = await snapshot();

      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expectRpcSuccess(await finalize(row.reminder_id as string, "sent"));

      expect(await snapshot()).toEqual(before);
    });

    test("an invitation reminder grants no document-upload request (Nachreichung access stays closed)", async () => {
      const c = await invited({ send: true });
      const [row] = expectRpcSuccess(await claim(c.inboundId)) as ClaimRow[];
      expectRpcSuccess(await finalize(row.reminder_id as string, "sent"));

      const open = (
        await dbPool.query("select * from public.applicant_open_document_request_requirement_ids($1)", [c.applicantId])
      ).rows;
      expect(open).toEqual([]);
    });
  });
});
