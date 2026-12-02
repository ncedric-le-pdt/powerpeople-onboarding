import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// zvoove_invitation_list_claimable must list exactly what claim_zvoove_invitation can claim, oldest attempt first.
// Pure database test: no email, no application service.
describe.skipIf(!hasIsolatedTestEnvironment)("zvoove_invitation_list_claimable", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const inboundIds: string[] = [];
  const applicantIds: string[] = [];
  let counter = 0;

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterAll(async () => {
    if (dbPool) await dbPool.end();
  });

  afterEach(async () => {
    // Inbound rows first: their applicant_id foreign key has no cascade.
    if (inboundIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [inboundIds]);
      inboundIds.length = 0;
    }
    if (applicantIds.length > 0) {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [applicantIds]);
      applicantIds.length = 0;
    }
  });

  /** Imported, in-progress applicant through the real import RPCs, and one invitation row in the given state. */
  async function createInvitation(
    options: { status?: string; lastAttemptedMinutesAgo?: number; claimedMinutesAgo?: number; createdMinutesAgo?: number } = {},
  ) {
    counter += 1;
    const resourceId = `9${Date.now()}${counter}`;
    const inserted = await dbPool.query(
      "insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id) values ($1, 'discovered', 100) returning id",
      [resourceId],
    );
    const inboundId = inserted.rows[0].id as string;
    inboundIds.push(inboundId);

    const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as {
      claim_token: string;
    }[];
    const imported = expectRpcSuccess(
      await client.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: 100,
        p_first_name: "Queue",
        p_last_name: "Testperson",
        p_email: `queue-${Date.now()}-${randomUUID()}@example.invalid`,
        p_phone: null,
        p_resume_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
        p_personalnummer_source: "candidate_id",
      }),
    ) as { applicant_id: string }[];
    const applicantId = imported[0].applicant_id;
    applicantIds.push(applicantId);

    const status = options.status ?? "pending";
    const { rows } = await dbPool.query(
      `insert into public.applicant_invitations
         (zvoove_inbound_candidate_id, applicant_id, status, last_attempted_at, claimed_at, claim_token, created_at)
       values ($1, $2, $3,
         case when $4::int is null then null else now() - make_interval(mins => $4::int) end,
         case when $5::int is null then null else now() - make_interval(mins => $5::int) end,
         case when $3 = 'claimed' then gen_random_uuid() else null end,
         now() - make_interval(mins => coalesce($6::int, 0)))
       on conflict (zvoove_inbound_candidate_id) do update
         set status = excluded.status, last_attempted_at = excluded.last_attempted_at,
             claimed_at = excluded.claimed_at, claim_token = excluded.claim_token, created_at = excluded.created_at
       returning id`,
      [
        inboundId,
        applicantId,
        status,
        options.lastAttemptedMinutesAgo ?? null,
        options.claimedMinutesAgo ?? null,
        options.createdMinutesAgo ?? null,
      ],
    );
    return { invitationId: rows[0].id as string, applicantId, inboundId };
  }

  async function listClaimable(limit = 100): Promise<string[]> {
    const rows = expectRpcSuccess(await client.rpc("zvoove_invitation_list_claimable", { p_limit: limit })) as {
      id: string;
    }[];
    return rows.map((row) => row.id);
  }

  /** Whether claim_zvoove_invitation would claim this row right now (it does claim it: use last). */
  async function isClaimable(invitationId: string): Promise<boolean> {
    const rows = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as unknown[];
    return rows.length === 1;
  }

  test("lists a pending invitation of an in-progress applicant", async () => {
    const { invitationId } = await createInvitation();
    expect(await listClaimable()).toContain(invitationId);
  });

  test("leaves out an invitation whose applicant is no longer in progress", async () => {
    const { invitationId, applicantId } = await createInvitation();
    await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);
    expect(await listClaimable()).not.toContain(invitationId);
  });

  test("leaves out an invitation of a suppressed applicant", async () => {
    const { invitationId, applicantId } = await createInvitation();
    await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [applicantId]);
    expect(await listClaimable()).not.toContain(invitationId);
  });

  test("leaves out an invitation of an applicant with an archive row, even while the applicant is still in progress", async () => {
    const { invitationId, applicantId } = await createInvitation();
    await dbPool.query("insert into public.applicant_archives (applicant_id, source) values ($1, 'manual')", [applicantId]);
    expect(await listClaimable()).not.toContain(invitationId);
    expect(await isClaimable(invitationId)).toBe(false);
  });

  test("failed rows: inside the back-off they are left out, after it they are listed", async () => {
    const fresh = await createInvitation({ status: "failed", lastAttemptedMinutesAgo: 0 });
    const old = await createInvitation({ status: "failed", lastAttemptedMinutesAgo: 24 * 60 });
    const listed = await listClaimable();
    expect(listed).not.toContain(fresh.invitationId);
    expect(listed).toContain(old.invitationId);
  });

  test("claimed rows: a fresh claim is left out, a stale one is listed", async () => {
    const fresh = await createInvitation({ status: "claimed", claimedMinutesAgo: 0 });
    const stale = await createInvitation({ status: "claimed", claimedMinutesAgo: 24 * 60 });
    const listed = await listClaimable();
    expect(listed).not.toContain(fresh.invitationId);
    expect(listed).toContain(stale.invitationId);
  });

  test("sent and blocked invitations are never listed", async () => {
    const sent = await createInvitation({ status: "sent" });
    const blocked = await createInvitation({ status: "blocked_data" });
    const listed = await listClaimable();
    expect(listed).not.toContain(sent.invitationId);
    expect(listed).not.toContain(blocked.invitationId);
  });

  test("orders by oldest attempt first, never-attempted by creation time", async () => {
    const newest = await createInvitation({ createdMinutesAgo: 1 });
    const oldestPending = await createInvitation({ createdMinutesAgo: 600 });
    const oldFailed = await createInvitation({ status: "failed", lastAttemptedMinutesAgo: 300 });
    const mine = new Set([newest.invitationId, oldestPending.invitationId, oldFailed.invitationId]);
    const order = (await listClaimable()).filter((id) => mine.has(id));
    expect(order).toEqual([oldestPending.invitationId, oldFailed.invitationId, newest.invitationId]);
  });

  test("rows that can never be claimed no longer crowd out a new invitation (limit 20)", async () => {
    const stuck: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const { invitationId, applicantId } = await createInvitation({ status: "failed", lastAttemptedMinutesAgo: 60 * 24 * 30 });
      await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);
      stuck.push(invitationId);
    }
    // The oldest eligible row, so rows other test files create at the same moment cannot push it out of the batch.
    const fresh = await createInvitation({ createdMinutesAgo: 60 * 24 * 60 });
    const listed = await listClaimable(20);
    expect(listed).toContain(fresh.invitationId);
    expect(listed.some((id) => stuck.includes(id))).toBe(false);
  });

  test("permanently blocked, sent, archived and stale-failed rows together cannot keep an eligible invitation out of a batch of 20", async () => {
    const dead: string[] = [];
    for (let i = 0; i < 8; i += 1) dead.push((await createInvitation({ status: "blocked_data", createdMinutesAgo: 60 * 24 * 40 })).invitationId);
    for (let i = 0; i < 8; i += 1) dead.push((await createInvitation({ status: "sent", createdMinutesAgo: 60 * 24 * 40 })).invitationId);
    for (let i = 0; i < 8; i += 1) {
      const row = await createInvitation({ status: "pending", createdMinutesAgo: 60 * 24 * 40 });
      await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [row.applicantId]);
      dead.push(row.invitationId);
    }
    const eligible = await createInvitation({ createdMinutesAgo: 60 * 24 * 60 });
    const listed = await listClaimable(20);
    expect(listed).toContain(eligible.invitationId);
    expect(listed.filter((id) => dead.includes(id))).toEqual([]);
  });

  test("the order is deterministic: equal timestamps fall back to the id, and repeated calls agree", async () => {
    const rows = [] as { invitationId: string }[];
    for (let i = 0; i < 5; i += 1) rows.push(await createInvitation());
    const ids = rows.map((row) => row.invitationId);
    await dbPool.query("update public.applicant_invitations set created_at = '2026-01-01T00:00:00Z', last_attempted_at = null where id = any($1::uuid[])", [ids]);
    const first = (await listClaimable()).filter((id) => ids.includes(id));
    const second = (await listClaimable()).filter((id) => ids.includes(id));
    expect(first).toEqual([...ids].sort());
    expect(second).toEqual(first);
  });

  test("batch limit: a smaller limit returns the oldest rows of the larger result, never more than asked", async () => {
    for (let i = 0; i < 6; i += 1) await createInvitation({ createdMinutesAgo: 600 - i });
    // One statement, so every limit is evaluated against the same snapshot even while other test files write.
    const { rows } = await dbPool.query(
      `select array(select id from public.zvoove_invitation_list_claimable(1)) as l1,
              array(select id from public.zvoove_invitation_list_claimable(3)) as l3,
              array(select id from public.zvoove_invitation_list_claimable(5)) as l5,
              array(select id from public.zvoove_invitation_list_claimable(100)) as l100`,
    );
    const { l1, l3, l5, l100 } = rows[0] as Record<string, string[]>;
    expect([l1.length, l3.length, l5.length]).toEqual([1, 3, 5]);
    expect(l1).toEqual(l100.slice(0, 1));
    expect(l3).toEqual(l100.slice(0, 3));
    expect(l5).toEqual(l100.slice(0, 5));
  });

  test("concurrent claims of one listed invitation: exactly one wins, and the winner leaves the list", async () => {
    const { invitationId } = await createInvitation();
    expect(await listClaimable()).toContain(invitationId);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => client.rpc("claim_zvoove_invitation", { p_id: invitationId })),
    );
    const winners = results.filter((result) => !result.error && (result.data as unknown[]).length === 1);
    expect(results.every((result) => !result.error)).toBe(true);
    expect(winners).toHaveLength(1);
    expect(await listClaimable()).not.toContain(invitationId);
  });

  test("two workers listing at the same time and claiming everything claim each invitation exactly once", async () => {
    const mine = [] as string[];
    for (let i = 0; i < 6; i += 1) mine.push((await createInvitation({ createdMinutesAgo: 100 + i })).invitationId);
    const worker = async () => {
      const claimed: string[] = [];
      for (const id of (await listClaimable()).filter((candidate) => mine.includes(candidate))) {
        const rows = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: id })) as unknown[];
        if (rows.length === 1) claimed.push(id);
      }
      return claimed;
    };
    const [a, b] = await Promise.all([worker(), worker()]);
    expect([...a, ...b].sort()).toEqual([...mine].sort());
    expect(a.filter((id) => b.includes(id))).toEqual([]);
  });

  test("parity with claim_zvoove_invitation: a row is listed exactly when it can be claimed", async () => {
    const cases = [
      await createInvitation(),
      await createInvitation({ status: "failed", lastAttemptedMinutesAgo: 0 }),
      await createInvitation({ status: "failed", lastAttemptedMinutesAgo: 24 * 60 }),
      await createInvitation({ status: "claimed", claimedMinutesAgo: 0 }),
      await createInvitation({ status: "claimed", claimedMinutesAgo: 24 * 60 }),
      await createInvitation({ status: "sent" }),
    ];
    const archived = await createInvitation();
    await dbPool.query("update public.applicants set status = 'archived' where id = $1", [archived.applicantId]);
    cases.push(archived);
    const withArchiveRow = await createInvitation();
    await dbPool.query("insert into public.applicant_archives (applicant_id, source) values ($1, 'manual')", [withArchiveRow.applicantId]);
    cases.push(withArchiveRow);
    const suppressed = await createInvitation();
    await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [suppressed.applicantId]);
    cases.push(suppressed);

    const listed = new Set(await listClaimable());
    for (const { invitationId } of cases) {
      const wasListed = listed.has(invitationId);
      expect(await isClaimable(invitationId), `invitation ${invitationId} listed=${wasListed}`).toBe(wasListed);
    }
  });

  test("rejects an invalid limit", async () => {
    expectRpcError(await client.rpc("zvoove_invitation_list_claimable", { p_limit: 0 }), "P0004");
    expectRpcError(await client.rpc("zvoove_invitation_list_claimable", { p_limit: 101 }), "P0004");
    expectRpcError(await client.rpc("zvoove_invitation_list_claimable", { p_limit: null }), "P0004");
  });

  test("access: only the owner and service_role may execute it; PUBLIC, anon and authenticated may not", async () => {
    const { rows } = await dbPool.query(
      `select pg_get_userbyid(p.proowner) as owner, p.prosecdef as security_definer, p.proconfig as config,
              array(select distinct g from (select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as g
                                    from aclexplode(p.proacl) a where a.privilege_type = 'EXECUTE') x order by g)::text[] as grantees,
              p.proacl is not null as has_explicit_acl,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
              has_function_privilege('service_role', p.oid, 'execute') as service
       from pg_proc p where p.oid = 'public.zvoove_invitation_list_claimable(integer)'::regprocedure`,
    );
    const claim = await dbPool.query(
      `select pg_get_userbyid(proowner) as owner,
              array(select distinct g from (select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as g
                                    from aclexplode(proacl) a where a.privilege_type = 'EXECUTE') x order by g)::text[] as grantees
       from pg_proc where oid = 'public.claim_zvoove_invitation(uuid)'::regprocedure`,
    );
    expect(rows[0].security_definer).toBe(true);
    expect((rows[0].config as string[]).join(";")).toContain("search_path=");
    expect(rows[0].has_explicit_acl).toBe(true);
    expect(rows[0].grantees).toEqual([rows[0].owner, "service_role"].sort());
    expect({ anon: rows[0].anon, authenticated: rows[0].authenticated, service: rows[0].service }).toEqual({
      anon: false,
      authenticated: false,
      service: true,
    });
    // Same owner and same grantees as the claim function it mirrors.
    expect(rows[0].owner).toBe(claim.rows[0].owner);
    expect(rows[0].grantees).toEqual(claim.rows[0].grantees);
  });

  test("it only reads: the same call twice changes no invitation row", async () => {
    const { invitationId } = await createInvitation();
    const hash = () =>
      dbPool.query("select md5(string_agg(to_jsonb(i)::text, ',' order by i.id)) as h from public.applicant_invitations i where i.id = $1", [
        invitationId,
      ]);
    const before = await hash();
    await listClaimable();
    await listClaimable();
    const after = await hash();
    expect(after.rows[0].h).toBe(before.rows[0].h);
  });
});
