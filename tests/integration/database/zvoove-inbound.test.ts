import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

function resourceId(): string {
  return `zvoove-inbound-test-${Date.now()}-${randomUUID()}`;
}

// Postgres/PostgREST serializes timestamptz as e.g. "...+00:00", not
// JS's own toISOString() "...Z" — same instant, different string
// representation. Compare by parsed value, never by exact string.
function sameInstant(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return new Date(a).getTime() === new Date(b).getTime();
}

type InboundCandidateRow = {
  id: string;
  zvoove_resource_id: string;
  zvoove_office_id: number | null;
  status: string;
  claim_token: string | null;
  claimed_at: string | null;
  attempt_count: number;
  last_attempted_at: string | null;
  last_error_code: string | null;
  applicant_id: string | null;
};

function email(): string {
  return `zvoove-inbound-test-${Date.now()}-${randomUUID()}@example.invalid`;
}

function placeholderHash(): string {
  // A syntactically valid, unique-per-call sha256-shaped hex string —
  // exactly what the real generateResumeTokenPlaceholderHash() produces,
  // without needing to import server-only application code into a pure
  // SQL integration test.
  return randomUUID().replace(/-/g, "").padEnd(64, "0");
}

// This suite's own dedicated home for the T4 inbound-processing
// foundation — checkpoint activation/lease semantics and the durable
// candidate work-item state machine. Every test either activates its
// own checkpoint (cleared in beforeEach, since the checkpoint is a
// true singleton shared by the whole file) or generates a unique
// zvoove_resource_id (never colliding with another test's rows).
describe.skipIf(!hasIsolatedTestEnvironment)("zvoove inbound processing — checkpoint & candidate work items (T4)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const trackedCandidateIds: string[] = [];
  const trackedApplicantIds: string[] = [];

  beforeEach(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    await dbPool.query("delete from public.zvoove_inbound_checkpoint");
  });

  afterEach(async () => {
    // Inbound rows first — some reference applicants via applicant_id
    // (a plain FK, ON DELETE NO ACTION), so they must go before the
    // applicants themselves.
    if (trackedCandidateIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [trackedCandidateIds]);
      trackedCandidateIds.length = 0;
    }
    if (trackedApplicantIds.length > 0) {
      // Cascades to applicant_profiles and zvoove_links (both ON DELETE CASCADE).
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [trackedApplicantIds]);
      trackedApplicantIds.length = 0;
    }
  });

  async function activate(activatedAt: string) {
    return client.rpc("zvoove_inbound_activate_polling", { p_activated_at: activatedAt });
  }

  async function acquireLease() {
    return client.rpc("zvoove_inbound_acquire_ingestion_lease");
  }

  async function discover(token: string, id: string) {
    const result = expectRpcSuccess(
      await client.rpc("zvoove_inbound_discover_candidate", { p_ingestion_claim_token: token, p_zvoove_resource_id: id }),
    ) as InboundCandidateRow[];
    trackedCandidateIds.push(result[0].id);
    return result[0];
  }

  async function discoverOne(): Promise<{ row: InboundCandidateRow; leaseToken: string }> {
    const lease = expectRpcSuccess(await acquireLease()) as { ingestion_claim_token: string }[];
    const token = lease[0].ingestion_claim_token;
    const row = await discover(token, resourceId());
    // Release immediately — this helper's lease is only ever needed
    // transiently to perform one discovery, and several tests call it
    // more than once per test (e.g. requeue tests calling blockOn()
    // twice), which would otherwise deadlock against the still-live
    // lease from the first call.
    await client.rpc("zvoove_inbound_release_ingestion_lease", { p_token: token });
    return { row, leaseToken: token };
  }

  async function discoverAndClaim(): Promise<{ inboundId: string; resourceId: string; claimToken: string }> {
    const { row } = await discoverOne();
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id }),
    ) as InboundCandidateRow[];
    return { inboundId: row.id, resourceId: row.zvoove_resource_id, claimToken: claimed[0].claim_token! };
  }

  function importArgs(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      p_inbound_candidate_id: overrides.p_inbound_candidate_id,
      p_claim_token: overrides.p_claim_token,
      p_personalnummer: overrides.p_personalnummer ?? "PN-DEFAULT",
      p_zvoove_resource_id: overrides.p_zvoove_resource_id ?? "resource-default",
      p_zvoove_office_id: overrides.p_zvoove_office_id ?? 100,
      p_first_name: overrides.p_first_name ?? "Jasin",
      p_last_name: overrides.p_last_name ?? "Testperson",
      p_email: overrides.p_email ?? email(),
      p_phone: overrides.p_phone ?? "0151-1234567",
      p_resume_token_hash: overrides.p_resume_token_hash ?? placeholderHash(),
    };
  }

  describe("activation", () => {
    test("activating sets activated_at and last_confirmed_to to the given deliberate timestamp", async () => {
      const t0 = new Date("2026-01-01T00:00:00.000Z").toISOString();
      const rows = expectRpcSuccess(await activate(t0)) as Array<Record<string, unknown>>;

      expect(sameInstant(rows[0].activated_at as string, t0)).toBe(true);
      expect(sameInstant(rows[0].last_confirmed_to as string, t0)).toBe(true);
    });

    test("activating twice is rejected — activation is one-time and irreversible", async () => {
      await activate(new Date().toISOString());
      expectRpcError(await activate(new Date().toISOString()), "P0003");
    });

    test("p_activated_at is required", async () => {
      expectRpcError(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: null }), "P0004");
    });

    test("applying the migration does not itself activate polling", async () => {
      const { data } = await client.from("zvoove_inbound_checkpoint").select("id");
      expect(data).toEqual([]);
    });
  });

  describe("ingestion lease acquisition", () => {
    test("acquiring before activation is rejected with P0002", async () => {
      expectRpcError(await acquireLease(), "P0002");
    });

    test("acquiring after activation returns a fresh token and the current last_confirmed_to", async () => {
      const t0 = new Date("2026-02-01T00:00:00.000Z").toISOString();
      await activate(t0);

      const rows = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string; last_confirmed_to: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0].ingestion_claim_token).toBeTruthy();
      expect(sameInstant(rows[0].last_confirmed_to as string, t0)).toBe(true);
    });

    test("a second acquisition while a lease is live returns an empty result (no-op, not an error)", async () => {
      await activate(new Date().toISOString());
      expectRpcSuccess(await acquireLease());

      const rows = expectRpcSuccess(await acquireLease()) as unknown[];
      expect(rows).toEqual([]);
    });

    test("a stale lease can be reclaimed, and the old token is rejected afterward", async () => {
      await activate(new Date().toISOString());
      const first = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const oldToken = first[0].ingestion_claim_token;

      await dbPool.query(
        "update public.zvoove_inbound_checkpoint set ingestion_claimed_at = now() - interval '1 hour' where id = 1",
      );

      const second = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      expect(second).toHaveLength(1);
      expect(second[0].ingestion_claim_token).not.toBe(oldToken);

      // The old token can no longer write a discovery.
      expectRpcError(
        await client.rpc("zvoove_inbound_discover_candidate", {
          p_ingestion_claim_token: oldToken,
          p_zvoove_resource_id: resourceId(),
        }),
        "P0003",
      );
    });

    test("clean release requires the matching token — a mismatched release is a safe no-op", async () => {
      await activate(new Date().toISOString());
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const token = lease[0].ingestion_claim_token;

      const wrongRelease = expectRpcSuccess(await client.rpc("zvoove_inbound_release_ingestion_lease", { p_token: randomUUID() }));
      expect(wrongRelease).toBe(false);

      const correctRelease = expectRpcSuccess(
        await client.rpc("zvoove_inbound_release_ingestion_lease", { p_token: token }),
      );
      expect(correctRelease).toBe(true);

      // Released — a new acquisition succeeds immediately, without waiting for staleness.
      const reacquired = expectRpcSuccess(await acquireLease()) as unknown[];
      expect(reacquired).toHaveLength(1);
    });
  });

  describe("discovery idempotency", () => {
    test("discovering the same resource id twice under the same lease returns the same logical row", async () => {
      await activate(new Date().toISOString());
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const token = lease[0].ingestion_claim_token;
      const id = resourceId();

      const first = await discover(token, id);
      const second = await discover(token, id);

      expect(second.id).toBe(first.id);
      const { data } = await client.from("zvoove_inbound_candidates").select("id").eq("zvoove_resource_id", id);
      expect(data).toHaveLength(1);
    });

    test("discovering the same resource id across two separate ingestion runs still yields exactly one row", async () => {
      await activate(new Date().toISOString());
      const id = resourceId();

      const leaseA = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      await discover(leaseA[0].ingestion_claim_token, id);
      expectRpcSuccess(await client.rpc("zvoove_inbound_release_ingestion_lease", { p_token: leaseA[0].ingestion_claim_token }));

      const leaseB = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      await discover(leaseB[0].ingestion_claim_token, id);

      const { data } = await client.from("zvoove_inbound_candidates").select("id").eq("zvoove_resource_id", id);
      expect(data).toHaveLength(1);
    });

    test("discovery requires a currently-valid ingestion token", async () => {
      await activate(new Date().toISOString());
      expectRpcError(
        await client.rpc("zvoove_inbound_discover_candidate", {
          p_ingestion_claim_token: randomUUID(),
          p_zvoove_resource_id: resourceId(),
        }),
        "P0003",
      );
    });

    test("a blank resource id is rejected", async () => {
      await activate(new Date().toISOString());
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      expectRpcError(
        await client.rpc("zvoove_inbound_discover_candidate", {
          p_ingestion_claim_token: lease[0].ingestion_claim_token,
          p_zvoove_resource_id: "   ",
        }),
        "P0004",
      );
    });
  });

  describe("checkpoint monotonicity", () => {
    test("valid forward advancement succeeds and clears the lease", async () => {
      const t0 = new Date("2026-03-01T00:00:00.000Z").toISOString();
      await activate(t0);
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const token = lease[0].ingestion_claim_token;
      const newTo = new Date("2026-03-01T01:00:00.000Z").toISOString();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: token, p_new_to: newTo }),
      ) as Array<{ last_confirmed_to: string }>;
      expect(sameInstant(rows[0].last_confirmed_to as string, newTo)).toBe(true);

      const { data } = await client.from("zvoove_inbound_checkpoint").select("ingestion_claim_token").eq("id", 1).single();
      expect(data!.ingestion_claim_token).toBeNull();
    });

    test("equal-boundary advancement (new_to == last_confirmed_to) is deliberately allowed", async () => {
      const t0 = new Date("2026-03-02T00:00:00.000Z").toISOString();
      await activate(t0);
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: lease[0].ingestion_claim_token, p_new_to: t0 }),
      ) as Array<{ last_confirmed_to: string }>;
      expect(sameInstant(rows[0].last_confirmed_to as string, t0)).toBe(true);
    });

    test("backward advancement is rejected with P0004 and does not regress the checkpoint", async () => {
      const t0 = new Date("2026-03-03T02:00:00.000Z").toISOString();
      await activate(t0);
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const token = lease[0].ingestion_claim_token;
      const earlier = new Date("2026-03-03T01:00:00.000Z").toISOString();

      expectRpcError(await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: token, p_new_to: earlier }), "P0004");

      const { data } = await client
        .from("zvoove_inbound_checkpoint")
        .select("last_confirmed_to, ingestion_claim_token")
        .eq("id", 1)
        .single();
      expect(sameInstant(data!.last_confirmed_to, t0)).toBe(true);
      expect(data!.ingestion_claim_token).toBe(token); // lease untouched by the rejected attempt
    });

    test("a wrong/superseded token cannot advance the checkpoint — silently discarded, not an error", async () => {
      const t0 = new Date("2026-03-04T00:00:00.000Z").toISOString();
      await activate(t0);
      expectRpcSuccess(await acquireLease());
      const laterTo = new Date("2026-03-04T05:00:00.000Z").toISOString();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: randomUUID(), p_new_to: laterTo }),
      ) as unknown[];
      expect(rows).toEqual([]);

      const { data } = await client.from("zvoove_inbound_checkpoint").select("last_confirmed_to").eq("id", 1).single();
      expect(sameInstant(data!.last_confirmed_to, t0)).toBe(true);
    });

    test("advancing before activation is rejected with P0002", async () => {
      expectRpcError(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: randomUUID(), p_new_to: new Date().toISOString() }),
        "P0002",
      );
    });

    test("p_token is required — NULL is rejected outright, never evaluated as 'no active lease'", async () => {
      await activate(new Date().toISOString());
      expectRpcError(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: null, p_new_to: new Date().toISOString() }),
        "P0004",
      );
    });

    // The concurrency regression test for the fixed advance-checkpoint
    // fencing bug: a stale Worker A's token was reclaimed by Worker B,
    // yet A still attempts to advance using its now-superseded token.
    // Before the fix, this succeeded — the final UPDATE had no token
    // condition of its own, so A's write landed unconditionally,
    // regressing last_confirmed_to and clearing B's live lease. This is
    // deliberately NOT the earlier "a wrong/superseded token" test above
    // (which uses a token that was never valid at all) — A's token here
    // genuinely WAS the current, valid lease at claim time.
    test("a stale Worker A's token, reclaimed by Worker B, can never advance the checkpoint or clear B's lease — B remains authoritative", async () => {
      const t0 = new Date("2026-03-05T00:00:00.000Z").toISOString();
      await activate(t0);

      const leaseA = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const tokenA = leaseA[0].ingestion_claim_token;

      // Simulate A stalling past the ingestion lease staleness threshold.
      await dbPool.query(
        "update public.zvoove_inbound_checkpoint set ingestion_claimed_at = now() - interval '1 hour' where id = 1",
      );

      const leaseB = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const tokenB = leaseB[0].ingestion_claim_token;
      expect(tokenB).not.toBe(tokenA);

      // Zombie Worker A now tries to advance with its superseded token.
      const aAttempt = expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", {
          p_token: tokenA,
          p_new_to: new Date("2026-03-05T01:00:00.000Z").toISOString(),
        }),
      ) as unknown[];
      expect(aAttempt).toEqual([]); // silently discarded, not an error

      // The checkpoint must be untouched by A: still t0, and still
      // holding B's lease token — A's attempt must not have cleared it.
      const afterA = await client
        .from("zvoove_inbound_checkpoint")
        .select("last_confirmed_to, ingestion_claim_token")
        .eq("id", 1)
        .single();
      expect(sameInstant(afterA.data!.last_confirmed_to, t0)).toBe(true);
      expect(afterA.data!.ingestion_claim_token).toBe(tokenB);

      // B, the genuine current holder, can still advance normally.
      const bNewTo = new Date("2026-03-05T02:00:00.000Z").toISOString();
      const bAttempt = expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: tokenB, p_new_to: bNewTo }),
      ) as Array<{ last_confirmed_to: string }>;
      expect(sameInstant(bAttempt[0].last_confirmed_to, bNewTo)).toBe(true);
    });

    // Stronger proof: two genuinely concurrent connections racing the
    // same valid token against the same row, rather than sequentially
    // simulated timing. Exercises Postgres's own row-locking directly
    // against the atomic UPDATE, rather than PL/pgSQL logic alone.
    test("two truly concurrent advance attempts on the same token never both land — no lost-update, no corruption", async () => {
      const t0 = new Date("2026-03-06T00:00:00.000Z").toISOString();
      await activate(t0);
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const token = lease[0].ingestion_claim_token;

      const connA = await dbPool.connect();
      const connB = await dbPool.connect();
      const toA = "2026-03-06T01:00:00.000Z";
      const toB = "2026-03-06T02:00:00.000Z";
      try {
        const [resultA, resultB] = await Promise.all([
          connA.query("select * from public.zvoove_inbound_advance_checkpoint($1, $2)", [token, toA]),
          connB.query("select * from public.zvoove_inbound_advance_checkpoint($1, $2)", [token, toB]),
        ]);

        // Row-level locking serializes the two UPDATEs — whichever
        // commits first clears ingestion_claim_token, so the other's
        // own WHERE clause (which also requires that same token) then
        // matches zero rows. Exactly one of the two can ever succeed.
        const successCount = [resultA, resultB].filter((r) => r.rows.length > 0).length;
        expect(successCount).toBe(1);

        const { data } = await client
          .from("zvoove_inbound_checkpoint")
          .select("last_confirmed_to, ingestion_claim_token")
          .eq("id", 1)
          .single();
        const landedOnA = sameInstant(data!.last_confirmed_to, toA);
        const landedOnB = sameInstant(data!.last_confirmed_to, toB);
        expect(landedOnA || landedOnB).toBe(true);
        expect(landedOnA && landedOnB).toBe(false); // never both — no corrupted/mixed result
        expect(data!.ingestion_claim_token).toBeNull(); // whichever won, it released the lease
      } finally {
        connA.release();
        connB.release();
      }
    });
  });

  describe("candidate claim fencing", () => {
    test("claiming a discovered row succeeds and returns a fresh token", async () => {
      await activate(new Date().toISOString());
      const { row } = await discoverOne();

      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id }),
      ) as InboundCandidateRow[];
      expect(claimed).toHaveLength(1);
      expect(claimed[0].claim_token).toBeTruthy();
    });

    test("claiming an already-live-claimed row returns empty — no check-then-update race possible", async () => {
      await activate(new Date().toISOString());
      const { row } = await discoverOne();
      expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id }));

      const secondClaim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as unknown[];
      expect(secondClaim).toEqual([]);
    });

    test("blocked states (office_unmapped, personalnummer_unresolved) are never claimable", async () => {
      await activate(new Date().toISOString());
      const { row } = await discoverOne();
      const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as InboundCandidateRow[];
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: row.id,
          p_claim_token: claim[0].claim_token,
          p_status: "office_unmapped",
          p_zvoove_office_id: 999999,
          p_error_code: "office_unmapped",
        }),
      );

      const attemptedClaim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as unknown[];
      expect(attemptedClaim).toEqual([]);
    });

    test("a stale claim can be reclaimed, and Worker A's finalize with its old token fails safely while Worker B remains authoritative", async () => {
      await activate(new Date().toISOString());
      const { row } = await discoverOne();

      const claimA = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id }),
      ) as InboundCandidateRow[];
      const tokenA = claimA[0].claim_token!;

      // Simulate Worker A stalling past the staleness threshold.
      await dbPool.query("update public.zvoove_inbound_candidates set claimed_at = now() - interval '1 hour' where id = $1", [
        row.id,
      ]);

      const claimB = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id }),
      ) as InboundCandidateRow[];
      const tokenB = claimB[0].claim_token!;
      expect(tokenB).not.toBe(tokenA);

      // Worker B finishes and finalizes successfully.
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: row.id,
          p_claim_token: tokenB,
          p_status: "personalnummer_unresolved",
          p_zvoove_office_id: 100,
          p_error_code: null,
        }),
      );

      // Worker A wakes up and attempts to finalize with its stale token — must fail safely and change nothing.
      expectRpcError(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: row.id,
          p_claim_token: tokenA,
          p_status: "processing_failed",
          p_zvoove_office_id: null,
          p_error_code: "stale_worker_a",
        }),
        "P0002",
      );

      const { data } = await client
        .from("zvoove_inbound_candidates")
        .select("status, zvoove_office_id, last_error_code")
        .eq("id", row.id)
        .single();
      // B's outcome is authoritative — untouched by A's rejected finalize.
      expect(data!.status).toBe("personalnummer_unresolved");
      expect(data!.zvoove_office_id).toBe(100);
      expect(data!.last_error_code).toBeNull();
    });
  });

  describe("finalize — allowed transitions and validation", () => {
    test.each(["processing_failed", "office_unmapped", "personalnummer_unresolved"])(
      "finalize accepts target status %s",
      async (status) => {
        await activate(new Date().toISOString());
        const { row } = await discoverOne();
        const claim = expectRpcSuccess(
          await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id }),
        ) as InboundCandidateRow[];

        const finalized = expectRpcSuccess(
          await client.rpc("zvoove_inbound_finalize_candidate", {
            p_id: row.id,
            p_claim_token: claim[0].claim_token,
            p_status: status,
            p_zvoove_office_id: 100,
            p_error_code: null,
          }),
        ) as InboundCandidateRow[];
        expect(finalized[0].status).toBe(status);
      },
    );

    test.each(["discovered", "imported", "bewerber"])("finalize rejects invalid target status %s", async (status) => {
      await activate(new Date().toISOString());
      const { row } = await discoverOne();
      const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as InboundCandidateRow[];

      expectRpcError(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: row.id,
          p_claim_token: claim[0].claim_token,
          p_status: status,
          p_zvoove_office_id: null,
          p_error_code: null,
        }),
        "P0004",
      );
    });

    test("finalize increments attempt_count and clears the claim", async () => {
      await activate(new Date().toISOString());
      const { row } = await discoverOne();
      const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as InboundCandidateRow[];

      const finalized = expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: row.id,
          p_claim_token: claim[0].claim_token,
          p_status: "processing_failed",
          p_zvoove_office_id: null,
          p_error_code: "timeout",
        }),
      ) as InboundCandidateRow[];

      expect(finalized[0].attempt_count).toBe(1);
      expect(finalized[0].claim_token).toBeNull();
      expect(finalized[0].claimed_at).toBeNull();
      expect(finalized[0].last_error_code).toBe("timeout");
    });
  });

  describe("blocked-state requeue", () => {
    async function blockOn(status: "office_unmapped" | "personalnummer_unresolved") {
      const { row } = await discoverOne();
      const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as InboundCandidateRow[];
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: row.id,
          p_claim_token: claim[0].claim_token,
          p_status: status,
          p_zvoove_office_id: 100,
          p_error_code: status,
        }),
      );
      return row.id;
    }

    test("requeue returns a blocked row to discovered and clears claim fields", async () => {
      await activate(new Date().toISOString());
      const id = await blockOn("office_unmapped");

      const requeued = expectRpcSuccess(
        await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "office_unmapped" }),
      ) as Array<{ id: string }>;
      expect(requeued.map((r) => r.id)).toContain(id);

      const { data } = await client
        .from("zvoove_inbound_candidates")
        .select("status, claim_token, claimed_at, attempt_count")
        .eq("id", id)
        .single();
      expect(data!.status).toBe("discovered");
      expect(data!.claim_token).toBeNull();
      expect(data!.claimed_at).toBeNull();
      expect(data!.attempt_count).toBe(1); // lifetime history preserved, not reset
    });

    test("a requeued row becomes claimable again", async () => {
      await activate(new Date().toISOString());
      const id = await blockOn("personalnummer_unresolved");
      expectRpcSuccess(await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "personalnummer_unresolved" }));

      const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: id })) as unknown[];
      expect(claim).toHaveLength(1);
    });

    test("requeue only affects rows currently in the requested status", async () => {
      await activate(new Date().toISOString());
      const officeUnmappedId = await blockOn("office_unmapped");
      const personalnummerUnresolvedId = await blockOn("personalnummer_unresolved");

      const requeued = expectRpcSuccess(
        await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "office_unmapped" }),
      ) as Array<{ id: string }>;
      const requeuedIds = requeued.map((r) => r.id);
      expect(requeuedIds).toContain(officeUnmappedId);
      expect(requeuedIds).not.toContain(personalnummerUnresolvedId);
    });

    test("an invalid p_from_status is rejected with P0004", async () => {
      expectRpcError(await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "discovered" }), "P0004");
      expectRpcError(await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "imported" }), "P0004");
    });
  });

  // T5: the atomic import RPC. Deliberately kept in this same file/
  // describe block (not a separate file) — zvoove_inbound_checkpoint is
  // a true singleton, and every helper here (discoverAndClaim, activate)
  // touches it; a second file managing that same singleton independently
  // races this one whenever vitest runs both files concurrently.
  describe("zvoove_inbound_import_candidate (T5) — successful import", () => {
    test("CASE A shape: resolved personalnummer equal to the resource id string", async () => {
      await activate(new Date().toISOString());
      const { inboundId, resourceId: resId, claimToken } = await discoverAndClaim();
      const applicantEmail = email();

      const rows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({
            p_inbound_candidate_id: inboundId,
            p_claim_token: claimToken,
            p_personalnummer: resId,
            p_zvoove_resource_id: resId,
            p_email: applicantEmail,
          }),
        ),
      ) as Array<{ applicant_id: string }>;
      const applicantId = rows[0].applicant_id;
      trackedApplicantIds.push(applicantId);

      const { data: applicant } = await client
        .from("applicants")
        .select("email, phone, resume_token_hash, resume_token_id")
        .eq("id", applicantId)
        .single();
      expect(applicant!.email).toBe(applicantEmail.toLowerCase());
      expect(applicant!.phone).toBe("0151-1234567");
      expect(applicant!.resume_token_hash).toBeTruthy();
      expect(applicant!.resume_token_id).toBeNull();

      const { data: profile } = await client
        .from("applicant_profiles")
        .select("first_name, last_name, branch")
        .eq("applicant_id", applicantId)
        .single();
      expect(profile).toEqual({ first_name: "Jasin", last_name: "Testperson", branch: "Mannheim" });

      const { data: link } = await client
        .from("zvoove_links")
        .select("personalnummer, zvoove_resource_id, resource_type, zvoove_office_id, branch, applicant_id")
        .eq("applicant_id", applicantId)
        .single();
      expect(link).toMatchObject({
        personalnummer: resId,
        zvoove_resource_id: resId,
        resource_type: "candidate",
        zvoove_office_id: 100,
        branch: "Mannheim",
        applicant_id: applicantId,
      });

      const { data: inbound } = await client
        .from("zvoove_inbound_candidates")
        .select("status, applicant_id, claim_token, claimed_at")
        .eq("id", inboundId)
        .single();
      expect(inbound).toMatchObject({ status: "imported", applicant_id: applicantId, claim_token: null, claimed_at: null });
    });

    test("CASE B shape: resolved personalnummer completely different from the resource id", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const rows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({
            p_inbound_candidate_id: inboundId,
            p_claim_token: claimToken,
            p_personalnummer: "PN-987654",
            p_zvoove_resource_id: "candidate-resource-123",
          }),
        ),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const { data: link } = await client
        .from("zvoove_links")
        .select("personalnummer, zvoove_resource_id")
        .eq("applicant_id", rows[0].applicant_id)
        .single();
      expect(link).toEqual({ personalnummer: "PN-987654", zvoove_resource_id: "candidate-resource-123" });
    });

    test("the placeholder resume_token_hash exists but constructs no usable resume URL: resume_token_id is NULL", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken })),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const { data } = await client.from("applicants").select("resume_token_hash, resume_token_id").eq("id", rows[0].applicant_id).single();
      expect(data!.resume_token_hash).toMatch(/^[0-9a-f]{1,64}$/i);
      expect(data!.resume_token_id).toBeNull();
    });
  });

  describe("zvoove_inbound_import_candidate (T5) — validation and office resolution", () => {
    test("blank personalnummer is rejected with P0004", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      expectRpcError(
        await client.rpc("zvoove_inbound_import_candidate", importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken, p_personalnummer: "  " })),
        "P0004",
      );
    });

    test("unmapped office is rejected with P0004 and creates ZERO applicant/profile/link rows", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const emailAttempt = email();

      expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken, p_zvoove_office_id: 987654321, p_email: emailAttempt }),
        ),
        "P0004",
      );

      const { data: applicantsForAttempt } = await client.from("applicants").select("id").eq("email", emailAttempt);
      expect(applicantsForAttempt).toHaveLength(0);

      const { data: inbound } = await client
        .from("zvoove_inbound_candidates")
        .select("status, applicant_id, claim_token")
        .eq("id", inboundId)
        .single();
      expect(inbound!.applicant_id).toBeNull();
      expect(inbound!.claim_token).toBe(claimToken);
    });

    test("wrong claim token is rejected with P0002 and creates ZERO rows", async () => {
      await activate(new Date().toISOString());
      const { inboundId } = await discoverAndClaim();

      const emailAttempt = email();
      expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: randomUUID(), p_email: emailAttempt }),
        ),
        "P0002",
      );
      const { data: applicantsForAttempt } = await client.from("applicants").select("id").eq("email", emailAttempt);
      expect(applicantsForAttempt).toHaveLength(0);
    });
  });

  describe("zvoove_inbound_import_candidate (T5) — identity conflict classification (named-constraint precision)", () => {
    test("a normalized email collision is a recognized identity conflict (P0003)", async () => {
      await activate(new Date().toISOString());
      const sharedEmail = email();

      const first = await discoverAndClaim();
      const firstRows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: first.inboundId, p_claim_token: first.claimToken, p_personalnummer: "PN-first", p_email: sharedEmail }),
        ),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(firstRows[0].applicant_id);

      const second = await discoverAndClaim();
      const collidingEmail = `  ${sharedEmail.toUpperCase()}  `;
      expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: second.inboundId, p_claim_token: second.claimToken, p_personalnummer: "PN-second", p_email: collidingEmail }),
        ),
        "P0003",
      );

      const { data: onlyOneApplicant } = await client.from("applicants").select("id").eq("email", sharedEmail.toLowerCase());
      expect(onlyOneApplicant).toHaveLength(1);
    });

    test("a personalnummer collision is a recognized identity conflict (P0003)", async () => {
      await activate(new Date().toISOString());
      const sharedPersonalnummer = `PN-shared-${randomUUID()}`;

      const first = await discoverAndClaim();
      const firstRows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: first.inboundId, p_claim_token: first.claimToken, p_personalnummer: sharedPersonalnummer }),
        ),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(firstRows[0].applicant_id);

      const second = await discoverAndClaim();
      expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: second.inboundId, p_claim_token: second.claimToken, p_personalnummer: sharedPersonalnummer }),
        ),
        "P0003",
      );

      const { data: links } = await client.from("zvoove_links").select("applicant_id").eq("personalnummer", sharedPersonalnummer);
      expect(links).toHaveLength(1);
    });

    test("an unexpected unique violation (resume_token_hash collision) is NOT mislabeled as identity_conflict — it fails as an internal error (P0005)", async () => {
      await activate(new Date().toISOString());
      const fixedHash = placeholderHash();

      const first = await discoverAndClaim();
      const firstRows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: first.inboundId, p_claim_token: first.claimToken, p_resume_token_hash: fixedHash }),
        ),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(firstRows[0].applicant_id);

      const second = await discoverAndClaim();
      const error = expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: second.inboundId, p_claim_token: second.claimToken, p_resume_token_hash: fixedHash }),
        ),
        "P0005",
      );
      expect(error.code).not.toBe("P0003");
    });
  });

  describe("zvoove_inbound_import_candidate (T5) — fencing: stale worker cannot commit after reclaim", () => {
    test("Worker A's stale claim is reclaimed by Worker B; A's import attempt fails safely and creates ZERO rows; B's import succeeds", async () => {
      await activate(new Date().toISOString());
      const { inboundId, resourceId: resId, claimToken: tokenA } = await discoverAndClaim();

      await dbPool.query("update public.zvoove_inbound_candidates set claimed_at = now() - interval '1 hour' where id = $1", [inboundId]);

      const claimB = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as InboundCandidateRow[];
      const tokenB = claimB[0].claim_token!;
      expect(tokenB).not.toBe(tokenA);

      const emailA = email();

      expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: tokenA, p_personalnummer: "PN-worker-a", p_email: emailA }),
        ),
        "P0002",
      );

      const { data: applicantsForA } = await client.from("applicants").select("id").eq("email", emailA);
      expect(applicantsForA).toHaveLength(0);

      const { data: inboundAfterA } = await client.from("zvoove_inbound_candidates").select("status, applicant_id").eq("id", inboundId).single();
      expect(inboundAfterA).toMatchObject({ status: "discovered", applicant_id: null });

      const bRows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: tokenB, p_personalnummer: resId }),
        ),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(bRows[0].applicant_id);

      const { data: inbound } = await client.from("zvoove_inbound_candidates").select("status, applicant_id").eq("id", inboundId).single();
      expect(inbound).toMatchObject({ status: "imported", applicant_id: bRows[0].applicant_id });
    });

    test("two genuinely concurrent import attempts on the same claim token: exactly one succeeds, the other creates zero rows", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const connA = await dbPool.connect();
      const connB = await dbPool.connect();
      try {
        const emailA = email();
        const emailB = email();
        const hashA = placeholderHash();
        const hashB = placeholderHash();

        const [resultA, resultB] = await Promise.allSettled([
          connA.query(
            "select * from public.zvoove_inbound_import_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            [inboundId, claimToken, "PN-conc-a", "resource-conc-a", 100, "Alice", "Testperson", emailA, "0151-1111111", hashA],
          ),
          connB.query(
            "select * from public.zvoove_inbound_import_candidate($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
            [inboundId, claimToken, "PN-conc-b", "resource-conc-b", 100, "Bob", "Testperson", emailB, "0151-2222222", hashB],
          ),
        ]);

        const fulfilled = [resultA, resultB].filter((r) => r.status === "fulfilled");
        const rejected = [resultA, resultB].filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        const winnerRows = (fulfilled[0] as PromiseFulfilledResult<{ rows: { applicant_id: string }[] }>).value.rows;
        trackedApplicantIds.push(winnerRows[0].applicant_id);

        const { data: applicants } = await client.from("applicants").select("id").in("email", [emailA, emailB]);
        expect(applicants).toHaveLength(1);

        const { data: inbound } = await client.from("zvoove_inbound_candidates").select("status, applicant_id").eq("id", inboundId).single();
        expect(inbound!.status).toBe("imported");
        expect(inbound!.applicant_id).toBe(winnerRows[0].applicant_id);
      } finally {
        connA.release();
        connB.release();
      }
    });
  });

  describe("zvoove_inbound_import_candidate (T5) — idempotency after import", () => {
    test("an imported row can never be claimed again", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken })),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const reclaim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as unknown[];
      expect(reclaim).toEqual([]);
    });
  });

  describe("T5 blocked-state additions (candidate_data_incomplete, identity_conflict, import_failed)", () => {
    async function blockOnT5(status: "candidate_data_incomplete" | "identity_conflict") {
      const { inboundId, claimToken } = await discoverAndClaim();
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: inboundId,
          p_claim_token: claimToken,
          p_status: status,
          p_zvoove_office_id: 100,
          p_error_code: status,
        }),
      );
      return inboundId;
    }

    test("candidate_data_incomplete and identity_conflict rows are never auto-claimable", async () => {
      await activate(new Date().toISOString());
      const incompleteId = await blockOnT5("candidate_data_incomplete");
      const conflictId = await blockOnT5("identity_conflict");

      expect(expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: incompleteId }))).toEqual([]);
      expect(expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: conflictId }))).toEqual([]);
    });

    test("controlled requeue accepts candidate_data_incomplete", async () => {
      await activate(new Date().toISOString());
      const id = await blockOnT5("candidate_data_incomplete");
      const requeued = expectRpcSuccess(
        await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "candidate_data_incomplete" }),
      ) as Array<{ id: string }>;
      expect(requeued.map((r) => r.id)).toContain(id);
      const { data } = await client.from("zvoove_inbound_candidates").select("status").eq("id", id).single();
      expect(data!.status).toBe("discovered");
    });

    test("controlled requeue accepts identity_conflict", async () => {
      await activate(new Date().toISOString());
      const id = await blockOnT5("identity_conflict");
      const requeued = expectRpcSuccess(
        await client.rpc("zvoove_inbound_requeue_blocked", { p_from_status: "identity_conflict" }),
      ) as Array<{ id: string }>;
      expect(requeued.map((r) => r.id)).toContain(id);
    });

    test("import_failed rows are automatically claimable again (retryable)", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: inboundId,
          p_claim_token: claimToken,
          p_status: "import_failed",
          p_zvoove_office_id: 100,
          p_error_code: "P0005",
        }),
      );
      const reclaim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as unknown[];
      expect(reclaim).toHaveLength(1);
    });
  });
});

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove inbound processing — anon/authenticated denial", () => {
  test("anon cannot select from the checkpoint or candidate tables", async () => {
    const anon = createTestAnonClient();
    const checkpointResult = await anon.from("zvoove_inbound_checkpoint").select("*").limit(1);
    expect(checkpointResult.error).not.toBeNull();
    const candidatesResult = await anon.from("zvoove_inbound_candidates").select("*").limit(1);
    expect(candidatesResult.error).not.toBeNull();
  });
});
