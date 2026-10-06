import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
  setApplicantStatusForTest,
} from "../../helpers/database";
import { assertSafeTestEnvironment } from "../../helpers/environment";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  completeEuApplicantProfile,
  uploadRequiredDocumentsForTest,
  officeVerifyDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";
import { ZvooveFetchStub } from "../e2e/helpers/zvoove-fetch-stub";
import { runZvooveOnboardingCycle } from "@/lib/zvoove/onboarding-cycle";
import { runZvooveInboundIngestion } from "@/lib/zvoove/inbound/ingestion-service";
import { consumeApplicantRecovery } from "@/lib/applicants/recovery-service";
import { POST as postZvooveOnboardingRun } from "@/app/api/internal/zvoove-onboarding/run/route";
import { processInvitationForApplicant } from "@/lib/zvoove/invitation/targeted-processing-service";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Mocked once, at module scope, for the "Pipeline E2E" describe block
// far below (real T4/T5/T6/T8A services against local Postgres). Every
// other describe block in this file never imports any server-only
// application code (they call the RPC layer directly through plain
// Supabase clients), so this has zero effect on them.
//
// "server-only" is a no-op outside a bundler that aliases it for the
// browser (see its own package.json "browser" field) — Vitest's plain
// Node resolution never triggers that, so this mock is not strictly
// required the way it was for a unit test that also re-imports the
// mocked module's own actual implementation (see
// tests/unit/zvoove/onboarding-run-route.test.ts's own comment on this
// exact point) — kept anyway, for the same defensive reason that test
// keeps it, since the real cost of a wrong assumption here (a
// server-only guard unexpectedly firing partway through this file's
// 250+ tests) is far higher than the cost of one inert mock.
vi.mock("server-only", () => ({}));

// A plain class, not an arrow-function vi.fn() implementation (which
// cannot be invoked with `new`) — see
// tests/unit/email/send-zvoove-invitation-email.test.ts's identical
// convention. Only the "resend" package itself is mocked; the real
// sendZvooveInvitationEmail() (env checks, template rendering, error
// mapping) always executes for real.
const pipelineResendSendMock = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: pipelineResendSendMock };
  },
}));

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

  // One shared client/pool for the whole file (beforeAll/afterAll), not a
  // fresh pg.Pool per test (the original beforeEach here) — this file
  // grew to 75+ tests once Ticket T6's own describe blocks (below) were
  // added, and a fresh, never-explicitly-closed pg.Pool per test (relying
  // solely on pg's default ~10s idle-timeout to release connections)
  // stopped reliably staying under the local stack's 100-connection
  // ceiling once this file's tests ran alongside the rest of the ~28-file
  // integration suite — observed as "remaining connection slots are
  // reserved for roles with the SUPERUSER attribute" on the local stack,
  // not a logic bug in any RPC. One pool for the file's whole lifetime,
  // explicitly ended in afterAll, uses at most a handful of connections
  // regardless of test count.
  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterAll(async () => {
    await dbPool.end();
  });

  beforeEach(async () => {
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

    // T8B Part 2 — the durable, explicit first-window marker. Deliberately
    // NOT inferred from last_confirmed_to === activated_at anywhere in
    // this codebase (see the 20260922090000 migration's own header
    // comment for why that equality is not a sound invariant).
    test("activating leaves initial_window_completed_at NULL until the first successful checkpoint advancement", async () => {
      const t0 = new Date("2026-01-02T00:00:00.000Z").toISOString();
      await activate(t0);

      const { data } = await client
        .from("zvoove_inbound_checkpoint")
        .select("initial_window_completed_at")
        .eq("id", 1)
        .single();
      expect(data!.initial_window_completed_at).toBeNull();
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

    // T8B Part 2 — the caller needs this alongside last_confirmed_to to
    // decide its window without a second round trip (see
    // ingestion-service.ts's own windowFrom computation).
    test("acquiring after activation also returns initial_window_completed_at, null before any success", async () => {
      await activate(new Date().toISOString());
      const rows = expectRpcSuccess(await acquireLease()) as Array<{ initial_window_completed_at: string | null }>;
      expect(rows[0].initial_window_completed_at).toBeNull();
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

    // T8B Part 2 — the atomic COALESCE that establishes the durable
    // first-window marker, using the SAME p_new_to that
    // last_confirmed_to itself receives (never a separately computed
    // now()), so the two columns can never disagree about when the
    // first success happened.
    test("the first successful advancement sets initial_window_completed_at to exactly p_new_to", async () => {
      const t0 = new Date("2026-03-06T00:00:00.000Z").toISOString();
      await activate(t0);
      const lease = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const newTo = new Date("2026-03-06T00:05:00.000Z").toISOString();

      expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: lease[0].ingestion_claim_token, p_new_to: newTo }),
      );

      const { data } = await client
        .from("zvoove_inbound_checkpoint")
        .select("last_confirmed_to, initial_window_completed_at")
        .eq("id", 1)
        .single();
      expect(sameInstant(data!.last_confirmed_to, newTo)).toBe(true);
      expect(sameInstant(data!.initial_window_completed_at, newTo)).toBe(true);
    });

    test("a later successful advancement never overwrites an already-set initial_window_completed_at", async () => {
      const t0 = new Date("2026-03-07T00:00:00.000Z").toISOString();
      await activate(t0);
      const lease1 = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const firstTo = new Date("2026-03-07T00:05:00.000Z").toISOString();
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: lease1[0].ingestion_claim_token, p_new_to: firstTo }),
      );

      const lease2 = expectRpcSuccess(await acquireLease()) as Array<{ ingestion_claim_token: string }>;
      const secondTo = new Date("2026-03-07T00:10:00.000Z").toISOString();
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_advance_checkpoint", { p_token: lease2[0].ingestion_claim_token, p_new_to: secondTo }),
      );

      const { data } = await client
        .from("zvoove_inbound_checkpoint")
        .select("last_confirmed_to, initial_window_completed_at")
        .eq("id", 1)
        .single();
      expect(sameInstant(data!.last_confirmed_to, secondTo)).toBe(true);
      expect(sameInstant(data!.initial_window_completed_at, firstTo)).toBe(true); // unchanged by the second advance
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

  describe("zvoove_inbound_import_candidate — optional phone (Tickets 2-5)", () => {
    test("p_phone: null imports successfully — a genuine NULL, not a placeholder", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", {
          ...importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken }),
          p_phone: null,
        }),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const { data } = await client.from("applicants").select("phone").eq("id", rows[0].applicant_id).single();
      expect(data!.phone).toBeNull();
    });

    test("a blank p_phone ('   ') is normalized to NULL, never stored as an empty/blank string", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", {
          ...importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken }),
          p_phone: "   ",
        }),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const { data } = await client.from("applicants").select("phone").eq("id", rows[0].applicant_id).single();
      expect(data!.phone).toBeNull();
    });
  });

  describe("zvoove_inbound_import_candidate — personalnummer_source provenance (Ticket 1)", () => {
    test("omitting p_personalnummer_source defaults the link to external_payroll_employee_number — every existing caller is unaffected", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken })),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const { data: link } = await client
        .from("zvoove_links")
        .select("personalnummer_source")
        .eq("applicant_id", rows[0].applicant_id)
        .single();
      expect(link!.personalnummer_source).toBe("external_payroll_employee_number");
    });

    test("explicitly passing p_personalnummer_source='candidate_id' persists that provenance on the link", async () => {
      await activate(new Date().toISOString());
      const { inboundId, resourceId: resId, claimToken } = await discoverAndClaim();

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", {
          ...importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken, p_personalnummer: resId, p_zvoove_resource_id: resId }),
          p_personalnummer_source: "candidate_id",
        }),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(rows[0].applicant_id);

      const { data: link } = await client
        .from("zvoove_links")
        .select("personalnummer, personalnummer_source")
        .eq("applicant_id", rows[0].applicant_id)
        .single();
      expect(link).toEqual({ personalnummer: resId, personalnummer_source: "candidate_id" });
    });

    test("an invalid p_personalnummer_source is rejected with P0004 and creates no applicant", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      const applicantEmail = email();

      expectRpcError(
        await client.rpc("zvoove_inbound_import_candidate", {
          ...importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken, p_email: applicantEmail }),
          p_personalnummer_source: "something_unexpected",
        }),
        "P0004",
      );

      const { data: applicants } = await client.from("applicants").select("id").eq("email", applicantEmail);
      expect(applicants).toHaveLength(0);
    });
  });

  describe("zvoove_inbound_discover_candidate_unleased (Tickets 2-5 — fast discovery, no ingestion lease)", () => {
    test("works without acquiring the changelog's ingestion lease at all", async () => {
      const resourceId = `fast-discovery-${randomUUID()}`;
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
      ) as Array<{ zvoove_resource_id: string; status: string }>;
      expect(rows[0]).toMatchObject({ zvoove_resource_id: resourceId, status: "discovered" });
    });

    test("calling it twice for the same resource id is idempotent — exactly one row, no error", async () => {
      const resourceId = `fast-discovery-${randomUUID()}`;
      const first = expectRpcSuccess(
        await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
      ) as Array<{ id: string }>;
      const second = expectRpcSuccess(
        await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
      ) as Array<{ id: string }>;

      expect(second[0].id).toBe(first[0].id);
      const { data } = await client.from("zvoove_inbound_candidates").select("id").eq("zvoove_resource_id", resourceId);
      expect(data).toHaveLength(1);
    });

    test("two genuinely concurrent calls for the same new resource id: idempotent, exactly one row created", async () => {
      const resourceId = `fast-discovery-conc-${randomUUID()}`;
      const [a, b] = await Promise.all([
        client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
        client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
      ]);
      expectRpcSuccess(a);
      expectRpcSuccess(b);

      const { data } = await client.from("zvoove_inbound_candidates").select("id").eq("zvoove_resource_id", resourceId);
      expect(data).toHaveLength(1);
    });

    test("a blank resource id is rejected with P0004", async () => {
      expectRpcError(
        await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: "   " }),
        "P0004",
      );
    });
  });

  describe("email_missing — retryable status round trip (Tickets 2-5)", () => {
    test("finalizing as email_missing succeeds, and the row is immediately claimable again — no requeue needed", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const finalizeRows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: inboundId,
          p_claim_token: claimToken,
          p_status: "email_missing",
          p_zvoove_office_id: 100,
          p_error_code: "email_missing",
        }),
      ) as Array<{ status: string; claim_token: string | null }>;
      expect(finalizeRows[0]).toMatchObject({ status: "email_missing", claim_token: null });

      const reclaimRows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as Array<{ status: string; claim_token: string | null }>;
      expect(reclaimRows).toHaveLength(1);
      expect(reclaimRows[0].status).toBe("email_missing");
      expect(reclaimRows[0].claim_token).toBeTruthy();
    });

    test("a later successful import from email_missing transitions straight to imported", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: inboundId,
          p_claim_token: claimToken,
          p_status: "email_missing",
          p_zvoove_office_id: 100,
          p_error_code: "email_missing",
        }),
      );

      const reclaimed = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as InboundCandidateRow[];
      const newToken = reclaimed[0].claim_token!;

      const importRows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: newToken }),
        ),
      ) as Array<{ applicant_id: string }>;
      trackedApplicantIds.push(importRows[0].applicant_id);

      const { data: inbound } = await client
        .from("zvoove_inbound_candidates")
        .select("status, applicant_id")
        .eq("id", inboundId)
        .single();
      expect(inbound).toMatchObject({ status: "imported", applicant_id: importRows[0].applicant_id });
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

  function threeDaysFromNow(): string {
    return new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  }

  type InvitationRow = {
    id: string;
    zvoove_inbound_candidate_id: string;
    applicant_id: string;
    status: string;
    claim_token: string | null;
    claimed_at: string | null;
    attempt_count: number;
    last_attempted_at: string | null;
    last_error_code: string | null;
    sent_at: string | null;
  };

  // ---------------------------------------------------------------------
  // Bounded candidate-detail 404 handling (Ticket T8B Part 1)
  // ---------------------------------------------------------------------
  type StreakRow = {
    status: string;
    first_not_found_at: string | null;
    consecutive_not_found_count: number;
    last_error_code: string | null;
    claim_token: string | null;
    claimed_at: string | null;
    applicant_id: string | null;
  };

  async function getStreak(inboundId: string): Promise<StreakRow> {
    const { data } = await client
      .from("zvoove_inbound_candidates")
      .select("status, first_not_found_at, consecutive_not_found_count, last_error_code, claim_token, claimed_at, applicant_id")
      .eq("id", inboundId)
      .single();
    return data as StreakRow;
  }

/** Finalizes one 404 against an ALREADY-held claim token — the exact atomic RPC processing-service.ts calls for a real 404. */
  async function finalizeNotFound(inboundId: string, claimToken: string) {
    return expectRpcSuccess(
      await client.rpc("zvoove_inbound_finalize_candidate_not_found", { p_id: inboundId, p_claim_token: claimToken }),
    ) as { id: string; status: string }[];
  }

  /** Claims fresh (the row must currently be un-held/stale-claimed) and finalizes one 404 — for every 404 AFTER the first, since discoverAndClaim() itself already holds the first claim. */
  async function claimAndFinalizeNotFound(inboundId: string) {
    const claimed = expectRpcSuccess(
      await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
    ) as { claim_token: string }[];
    return finalizeNotFound(inboundId, claimed[0].claim_token);
  }

  async function ageFirstNotFoundAt(inboundId: string, minutesAgo: number) {
    await dbPool.query(
      "update public.zvoove_inbound_candidates set first_not_found_at = now() - ($2 || ' minutes')::interval where id = $1",
      [inboundId, minutesAgo],
    );
  }

  describe("candidate-detail 404 bounded handling (T8B Part 1)", () => {
    test("first 404: count=1, first_not_found_at set, status stays processing_failed", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      const rows = await finalizeNotFound(inboundId, claimToken);

      expect(rows[0].status).toBe("processing_failed");
      const streak = await getStreak(inboundId);
      expect(streak.consecutive_not_found_count).toBe(1);
      expect(streak.first_not_found_at).toBeTruthy();
      expect(streak.status).toBe("processing_failed");
      expect(streak.last_error_code).toBe("not_found");
      expect(streak.claim_token).toBeNull();
    });

    test("repeated 404s below threshold: count increments, first_not_found_at never moves", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      await finalizeNotFound(inboundId, claimToken);
      const afterFirst = await getStreak(inboundId);

      await claimAndFinalizeNotFound(inboundId);
      await claimAndFinalizeNotFound(inboundId);
      const afterThird = await getStreak(inboundId);

      expect(afterThird.consecutive_not_found_count).toBe(3);
      expect(afterThird.first_not_found_at).toBe(afterFirst.first_not_found_at);
      expect(afterThird.status).toBe("processing_failed");
    });

    test("count >= 6 but elapsed time < 30 minutes: still processing_failed", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      await finalizeNotFound(inboundId, claimToken); // count=1
      let lastRows;
      for (let i = 0; i < 5; i++) {
        lastRows = await claimAndFinalizeNotFound(inboundId); // count -> 6
      }

      expect(lastRows![0].status).toBe("processing_failed");
      const streak = await getStreak(inboundId);
      expect(streak.consecutive_not_found_count).toBe(6);
      expect(streak.status).toBe("processing_failed");
    });

    test("elapsed time >= 30 minutes but count < 6: still processing_failed", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      await finalizeNotFound(inboundId, claimToken); // count=1
      await ageFirstNotFoundAt(inboundId, 45);
      const rows = await claimAndFinalizeNotFound(inboundId); // count=2, elapsed>=30min

      expect(rows[0].status).toBe("processing_failed");
      const streak = await getStreak(inboundId);
      expect(streak.consecutive_not_found_count).toBe(2);
    });

    test("both thresholds satisfied: escalates to candidate_not_found, claim released", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();

      await finalizeNotFound(inboundId, claimToken); // count -> 1
      for (let i = 0; i < 4; i++) {
        await claimAndFinalizeNotFound(inboundId); // count -> 5
      }
      await ageFirstNotFoundAt(inboundId, 45);
      const rows = await claimAndFinalizeNotFound(inboundId); // count -> 6, elapsed>=30min

      expect(rows[0].status).toBe("candidate_not_found");
      const streak = await getStreak(inboundId);
      expect(streak.status).toBe("candidate_not_found");
      expect(streak.consecutive_not_found_count).toBe(6);
      expect(streak.claim_token).toBeNull();
      expect(streak.claimed_at).toBeNull();
    });

    test("a successful retrieval (reset RPC) followed by a downstream finalize resets the streak", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken);
      await claimAndFinalizeNotFound(inboundId); // count=2, active streak

      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as { claim_token: string }[];
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_reset_candidate_not_found_streak", { p_id: inboundId, p_claim_token: claimed[0].claim_token }),
      );

      const afterReset = await getStreak(inboundId);
      expect(afterReset.first_not_found_at).toBeNull();
      expect(afterReset.consecutive_not_found_count).toBe(0);

      // A downstream finalize (e.g. office_unmapped) afterward must not
      // disturb the already-reset streak.
      await client.rpc("zvoove_inbound_finalize_candidate", {
        p_id: inboundId,
        p_claim_token: claimed[0].claim_token,
        p_status: "office_unmapped",
        p_zvoove_office_id: 999,
        p_error_code: "office_unmapped",
      });
      const afterFinalize = await getStreak(inboundId);
      expect(afterFinalize.first_not_found_at).toBeNull();
      expect(afterFinalize.consecutive_not_found_count).toBe(0);
    });

    test("a successful retrieval followed by personalnummer_unresolved resets the streak", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken);

      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as { claim_token: string }[];
      await client.rpc("zvoove_inbound_reset_candidate_not_found_streak", { p_id: inboundId, p_claim_token: claimed[0].claim_token });
      await client.rpc("zvoove_inbound_finalize_candidate", {
        p_id: inboundId,
        p_claim_token: claimed[0].claim_token,
        p_status: "personalnummer_unresolved",
        p_zvoove_office_id: 100,
        p_error_code: null,
      });

      const streak = await getStreak(inboundId);
      expect(streak.status).toBe("personalnummer_unresolved");
      expect(streak.first_not_found_at).toBeNull();
      expect(streak.consecutive_not_found_count).toBe(0);
    });

    test("an inconclusive non-404 failure (timeout) after an existing streak preserves it unchanged", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken);
      await claimAndFinalizeNotFound(inboundId); // count=2
      const before = await getStreak(inboundId);

      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as { claim_token: string }[];
      // Exactly what processing-service.ts does for a non-404 GET
      // failure: the generic finalize RPC only, never the reset RPC.
      await client.rpc("zvoove_inbound_finalize_candidate", {
        p_id: inboundId,
        p_claim_token: claimed[0].claim_token,
        p_status: "processing_failed",
        p_zvoove_office_id: null,
        p_error_code: "timeout",
      });

      const after = await getStreak(inboundId);
      expect(after.consecutive_not_found_count).toBe(before.consecutive_not_found_count);
      expect(after.first_not_found_at).toBe(before.first_not_found_at);
      expect(after.status).toBe("processing_failed");
      expect(after.last_error_code).toBe("timeout");
    });

    test.each(["rate_limited", "server_error", "unexpected_status", "unauthorized"])(
      "an inconclusive non-404 failure (%s) after an existing streak preserves it unchanged",
      async (errorCode) => {
        await activate(new Date().toISOString());
        const { inboundId, claimToken } = await discoverAndClaim();
        await finalizeNotFound(inboundId, claimToken);
        const before = await getStreak(inboundId);

        const claimed = expectRpcSuccess(
          await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
        ) as { claim_token: string }[];
        await client.rpc("zvoove_inbound_finalize_candidate", {
          p_id: inboundId,
          p_claim_token: claimed[0].claim_token,
          p_status: "processing_failed",
          p_zvoove_office_id: null,
          p_error_code: errorCode,
        });

        const after = await getStreak(inboundId);
        expect(after.consecutive_not_found_count).toBe(before.consecutive_not_found_count);
        expect(after.first_not_found_at).toBe(before.first_not_found_at);
      },
    );

    test("a 404 after an inconclusive failure increments the previously-preserved streak, not a fresh one", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken); // count=1
      const afterFirst404 = await getStreak(inboundId);

      const claimed = expectRpcSuccess(
        await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId }),
      ) as { claim_token: string }[];
      await client.rpc("zvoove_inbound_finalize_candidate", {
        p_id: inboundId,
        p_claim_token: claimed[0].claim_token,
        p_status: "processing_failed",
        p_zvoove_office_id: null,
        p_error_code: "network_error",
      }); // inconclusive — preserves count=1

      const rows = await claimAndFinalizeNotFound(inboundId); // another 404 — should become count=2, not reset to 1

      expect(rows[0].status).toBe("processing_failed");
      const streak = await getStreak(inboundId);
      expect(streak.consecutive_not_found_count).toBe(2);
      expect(streak.first_not_found_at).toBe(afterFirst404.first_not_found_at);
    });

    test("candidate_not_found is not returned by the normal claim RPC", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken); // count -> 1
      for (let i = 0; i < 4; i++) await claimAndFinalizeNotFound(inboundId); // count -> 5
      await ageFirstNotFoundAt(inboundId, 45);
      await claimAndFinalizeNotFound(inboundId); // -> candidate_not_found

      const claimAttempt = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as unknown[];
      expect(claimAttempt).toEqual([]);
    });

    test("explicit requeue: candidate_not_found -> discovered, streak reset, claims cleared, applicant_id untouched", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken); // count -> 1
      for (let i = 0; i < 4; i++) await claimAndFinalizeNotFound(inboundId); // count -> 5
      await ageFirstNotFoundAt(inboundId, 45);
      await claimAndFinalizeNotFound(inboundId); // -> candidate_not_found

      const requeued = expectRpcSuccess(
        await client.rpc("zvoove_inbound_requeue_candidate_not_found", { p_id: inboundId }),
      ) as { id: string }[];
      expect(requeued[0].id).toBe(inboundId);

      const streak = await getStreak(inboundId);
      expect(streak.status).toBe("discovered");
      expect(streak.first_not_found_at).toBeNull();
      expect(streak.consecutive_not_found_count).toBe(0);
      expect(streak.claim_token).toBeNull();
      expect(streak.claimed_at).toBeNull();
      expect(streak.applicant_id).toBeNull();

      // Genuinely fresh: immediately claimable again.
      const claimAttempt = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as unknown[];
      expect(claimAttempt).toHaveLength(1);
    });

    test("requeue rejects a row that is not currently candidate_not_found", async () => {
      await activate(new Date().toISOString());
      const { inboundId } = await discoverAndClaim(); // still 'discovered', never blocked

      const result = await client.rpc("zvoove_inbound_requeue_candidate_not_found", { p_id: inboundId });

      expectRpcError(result, "P0002");
    });

    test("requeue rejects a nonexistent id", async () => {
      const result = await client.rpc("zvoove_inbound_requeue_candidate_not_found", { p_id: randomUUID() });
      expectRpcError(result, "P0002");
    });

    test("stale claim fencing: Worker A cannot finalize-not-found or reset-streak after Worker B reclaims", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken: workerAToken } = await discoverAndClaim();

      // Age the claim and let Worker B reclaim it.
      await dbPool.query("update public.zvoove_inbound_candidates set claimed_at = now() - interval '1 hour' where id = $1", [inboundId]);
      await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId });

      const notFoundResult = await client.rpc("zvoove_inbound_finalize_candidate_not_found", {
        p_id: inboundId,
        p_claim_token: workerAToken,
      });
      expectRpcError(notFoundResult, "P0002");

      const resetResult = await client.rpc("zvoove_inbound_reset_candidate_not_found_streak", {
        p_id: inboundId,
        p_claim_token: workerAToken,
      });
      expectRpcError(resetResult, "P0002");
    });

    test("an imported (terminal) row can never reach candidate_not_found — it is never claimable again", async () => {
      await activate(new Date().toISOString());
      const { inboundId, resourceId: resId, claimToken } = await discoverAndClaim();
      const importRows = expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs({ p_inbound_candidate_id: inboundId, p_claim_token: claimToken, p_personalnummer: resId, p_zvoove_resource_id: resId, p_email: email() }),
        ),
      ) as { applicant_id: string }[];
      // Tracked before any assertion, so afterEach removes the imported
      // applicant (and its profile/zvoove_links via cascade) even if a
      // later assertion fails. Previously the result was discarded and
      // every run left this applicant behind.
      trackedApplicantIds.push(importRows[0].applicant_id);

      const streak = await getStreak(inboundId);
      expect(streak.status).toBe("imported");
      expect(streak.first_not_found_at).toBeNull();
      expect(streak.consecutive_not_found_count).toBe(0);

      // Cannot even be claimed, so the not-found RPCs can never be reached.
      const claimAttempt = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as unknown[];
      expect(claimAttempt).toEqual([]);
      const requeueAttempt = await client.rpc("zvoove_inbound_requeue_candidate_not_found", { p_id: inboundId });
      expectRpcError(requeueAttempt, "P0002");
    });

    test("no PII is ever introduced into the streak/error metadata", async () => {
      await activate(new Date().toISOString());
      const { inboundId, claimToken } = await discoverAndClaim();
      await finalizeNotFound(inboundId, claimToken);

      const streak = await getStreak(inboundId);
      // The only new/error data is a timestamp, an integer, and the
      // fixed closed string 'not_found' — never an email, name, or
      // Zvoove resource id in the error code itself.
      expect(streak.last_error_code).toBe("not_found");
      expect(typeof streak.consecutive_not_found_count).toBe("number");
      expect(streak.first_not_found_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  /** Full T5 import via this file's own existing helpers, yielding a genuinely 'imported' inbound row + a real applicant — the exact T6 precondition. */
  async function importAndGetApplicant(): Promise<{ inboundId: string; applicantId: string }> {
    await activate(new Date().toISOString());
    const { inboundId, resourceId: resId, claimToken } = await discoverAndClaim();

    const rows = expectRpcSuccess(
      await client.rpc(
        "zvoove_inbound_import_candidate",
        importArgs({
          p_inbound_candidate_id: inboundId,
          p_claim_token: claimToken,
          p_personalnummer: resId,
          p_zvoove_resource_id: resId,
          p_email: email(),
        }),
      ),
    ) as { applicant_id: string }[];

    const applicantId = rows[0].applicant_id;
    trackedApplicantIds.push(applicantId);
    return { inboundId, applicantId };
  }

  async function reconcileAndGetInvitation(inboundId: string): Promise<InvitationRow> {
    expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));
    const { data } = await client
      .from("applicant_invitations")
      .select("id, zvoove_inbound_candidate_id, applicant_id, status, claim_token, claimed_at, attempt_count, last_attempted_at, last_error_code, sent_at")
      .eq("zvoove_inbound_candidate_id", inboundId)
      .single();
    return data as InvitationRow;
  }

  async function claimInvitation(invitationId: string) {
    return client.rpc("claim_zvoove_invitation", { p_id: invitationId });
  }

  async function ageInvitationClaim(invitationId: string) {
    await dbPool.query("update public.applicant_invitations set claimed_at = now() - interval '1 hour' where id = $1", [invitationId]);
  }

  async function ageInvitationFailure(invitationId: string) {
    await dbPool.query("update public.applicant_invitations set last_attempted_at = now() - interval '1 hour' where id = $1", [invitationId]);
  }

  /** Claims, creates an attempt, and finalizes it as 'failed' — the exact precondition every failed-reclaim-backoff test starts from. */
  async function claimAndFailInvitation(invitationId: string, errorCode = "provider_error"): Promise<void> {
    const claimed = expectRpcSuccess(await claimInvitation(invitationId)) as InvitationRow[];
    const attempt = expectRpcSuccess(
      await client.rpc("create_zvoove_invitation_attempt", {
        p_invitation_id: invitationId,
        p_claim_token: claimed[0].claim_token,
        p_token_hash: placeholderHash(),
        p_expires_at: threeDaysFromNow(),
      }),
    ) as { attempt_id: string }[];
    expectRpcSuccess(
      await client.rpc("finalize_zvoove_invitation_attempt", {
        p_attempt_id: attempt[0].attempt_id,
        p_claim_token: claimed[0].claim_token,
        p_status: "failed",
        p_error_code: errorCode,
      }),
    );
  }

  const INVITATION_LIFECYCLE_TEST_DECLARATIONS = {
    p_information_correct: true,
    p_privacy_notice_acknowledged: true,
    p_document_authenticity_confirmed: false,
    p_privacy_notice_version: "test-v1",
  };

  /**
   * Transitions a Zvoove-imported applicant from 'in_progress' to
   * 'submitted' through the real completeEuApplicantProfile +
   * submit_applicant_onboarding RPCs — the exact same "every fixture
   * through a real RPC" convention every other applicant-status
   * transition in this repository's tests already follows (see
   * tests/helpers/database.ts's own header comment). Used by the
   * invitation-lifecycle-eligibility tests below to prove the
   * Jasin-equivalent case: an applicant who legitimately completes
   * onboarding after their invitation reconciles/claims/is created.
   */
  async function submitApplicant(applicantId: string): Promise<void> {
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...INVITATION_LIFECYCLE_TEST_DECLARATIONS,
      }),
    );
  }

  // This suite's own home for the T6 invitation-workflow foundation.
  // Deliberately appended into this same file (not a new one), same
  // reasoning as T5's own tests living here rather than in a separate
  // file: every test below shares the T4 checkpoint/ingestion-lease
  // singleton via importAndGetApplicant() -> discoverAndClaim(), and
  // Vitest runs separate test *files* in parallel worker processes by
  // default — two files both claiming/releasing that one shared
  // singleton row concurrently produces exactly the kind of spurious
  // "ingestion lease is no longer valid" / "polling has not been
  // activated" failures a from-scratch separate file hit in practice.
  // Tests within one file run sequentially, which is what actually
  // keeps this safe.
  describe("zvoove invitation workflow (T6)", () => {
    describe("reconciliation", () => {
      test("a successfully imported candidate gets exactly one pending invitation row", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();

        const invitation = await reconcileAndGetInvitation(inboundId);

        expect(invitation).toMatchObject({
          zvoove_inbound_candidate_id: inboundId,
          applicant_id: applicantId,
          status: "pending",
          claim_token: null,
          attempt_count: 0,
        });
      });

      test("a non-imported candidate (still claimed, never imported) gets no invitation row", async () => {
        await activate(new Date().toISOString());
        const { inboundId } = await discoverAndClaim();

        expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));

        const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
        expect(data).toEqual([]);
      });

      test("repeated reconciliation is idempotent — no duplicate row, second call creates nothing new for the same candidate", async () => {
        const { inboundId } = await importAndGetApplicant();

        const first = expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile")) as { id: string }[];
        const second = expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile")) as { id: string }[];

        expect(first.length).toBeGreaterThan(0); // this candidate's row was created on the first call
        expect(second.find((r) => r.id === first[0]?.id)).toBeUndefined();

        const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
        expect(data).toHaveLength(1);
      });
    });

    describe("lifecycle eligibility (invitation-lifecycle-eligibility ticket)", () => {
      test("an imported candidate whose applicant is still in_progress reconciles (positive allowlist, baseline)", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();

        const { data: before } = await client.from("applicants").select("status").eq("id", applicantId).single();
        expect(before!.status).toBe("in_progress");

        await reconcileAndGetInvitation(inboundId);

        const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
        expect(data).toHaveLength(1);
      });

      test("an imported candidate whose applicant has already submitted gets no invitation row (Jasin-equivalent)", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        await submitApplicant(applicantId);

        const { data: statusAfter } = await client.from("applicants").select("status").eq("id", applicantId).single();
        expect(statusAfter!.status).toBe("submitted");

        expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));

        const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
        expect(data).toEqual([]);
      });

      test("an imported candidate whose applicant is 'completed' gets no invitation row (unreachable in production, positive allowlist proven anyway)", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        await setApplicantStatusForTest(dbPool, applicantId, "completed");

        expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));

        const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
        expect(data).toEqual([]);
      });

      test("an imported candidate whose applicant is 'archived' gets no invitation row (unreachable in production, positive allowlist proven anyway)", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        await setApplicantStatusForTest(dbPool, applicantId, "archived");

        expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));

        const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
        expect(data).toEqual([]);
      });

      test("Jasin-equivalent: submitted + export_ready office workflow + no invitation — still zero reconciliation eligibility", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();

        // office_transition_applicant_workflow's own required-document
        // gate (Ticket T11) only allows a transition INTO 'export_ready'
        // once every required document is uploaded and office-verified.
        // Document requirements are only seeded by
        // completeEuApplicantProfile (the last step inside it), and
        // upload/confirm both require the applicant to still be
        // 'in_progress' — so profile completion and document upload must
        // both happen before submit_applicant_onboarding, unlike
        // submitApplicant()'s own bundled order.
        await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
        const docTracker = new TestApplicantTracker();
        const uploaded = await uploadRequiredDocumentsForTest(client, applicantId, docTracker);

        expectRpcSuccess(
          await client.rpc("submit_applicant_onboarding", {
            p_applicant_id: applicantId,
            // Unlike submitApplicant()'s no-documents case, this test has
            // real uploaded documents by this point, so authenticity
            // confirmation is required.
            ...INVITATION_LIFECYCLE_TEST_DECLARATIONS,
            p_document_authenticity_confirmed: true,
          }),
        );

        // Office workflow status is a separate axis, deliberately never
        // referenced by zvoove_invitation_reconcile (confirmed by
        // inspection — see this migration's own header comment). Driving
        // it all the way to 'export_ready' through the real office RPCs
        // here proves that structurally-guaranteed irrelevance
        // empirically, not just by code reading — this is the exact
        // state Jasin was found in during the September 2026 production
        // investigation.
        const officeEmail = generateSyntheticOfficeEmail();
        const officeUser = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" });
        try {
          await officeVerifyDocumentsForTest(
            client,
            applicantId,
            uploaded.map((d) => d.documentId),
            officeUser.userId,
            officeUser.branch,
          );

          expectRpcSuccess(
            await client.rpc("office_transition_applicant_workflow", {
              p_applicant_id: applicantId,
              p_target_status: "export_ready",
              p_office_user_id: officeUser.userId,
              p_office_branch: officeUser.branch,
            }),
          );

          const { data: workflow } = await client
            .from("applicant_office_workflow")
            .select("status")
            .eq("applicant_id", applicantId)
            .single();
          expect(workflow!.status).toBe("export_ready");

          expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));

          const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
          expect(data).toEqual([]);
        } finally {
          await deleteTestOfficeUser(client, officeEmail);
          await docTracker.cleanup(client, dbPool);
        }
      });
    });

    describe("claim / fencing", () => {
      test("claims from pending, moves to 'claimed', and returns a fencing token", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);

        const rows = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        expect(rows[0].status).toBe("claimed");
        expect(rows[0].claim_token).toBeTruthy();
      });

      test("a fresh (non-stale) claimed row cannot be claimed again", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimInvitation(invitation.id);

        const secondAttempt = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        expect(secondAttempt).toEqual([]);
      });

      test("a stale claimed row can be reclaimed with a new, different fencing token", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const first = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        await ageInvitationClaim(invitation.id);

        const second = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        expect(second[0].status).toBe("claimed");
        expect(second[0].claim_token).not.toBe(first[0].claim_token);
      });

      test("Worker A cannot create an attempt after Worker B reclaims a stale invitation", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        await ageInvitationClaim(invitation.id);
        await claimInvitation(invitation.id); // Worker B reclaims

        const result = await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitation.id,
          p_claim_token: a[0].claim_token,
          p_token_hash: placeholderHash(),
          p_expires_at: threeDaysFromNow(),
        });

        expectRpcError(result, "P0002");
      });

      test("Worker A cannot finalize an attempt after Worker B reclaims", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attemptA = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: a[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string }[];

        await ageInvitationClaim(invitation.id);
        await claimInvitation(invitation.id); // Worker B reclaims

        const result = await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attemptA[0].attempt_id,
          p_claim_token: a[0].claim_token,
          p_status: "sent",
          p_error_code: null,
        });

        expectRpcError(result, "P0002");
      });

      test("Worker A cannot mark the invitation blocked after Worker B reclaims", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        await ageInvitationClaim(invitation.id);
        await claimInvitation(invitation.id); // Worker B reclaims

        const result = await client.rpc("finalize_zvoove_invitation_blocked", {
          p_invitation_id: invitation.id,
          p_claim_token: a[0].claim_token,
          p_error_code: "invalid_applicant_email",
        });

        expectRpcError(result, "P0002");
      });

      test("blocked_data is not claimable until explicitly requeued", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expectRpcSuccess(
          await client.rpc("finalize_zvoove_invitation_blocked", {
            p_invitation_id: invitation.id,
            p_claim_token: a[0].claim_token,
            p_error_code: "invalid_applicant_email",
          }),
        );

        const blockedClaimAttempt = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(blockedClaimAttempt).toEqual([]);

        const requeued = expectRpcSuccess(
          await client.rpc("requeue_blocked_zvoove_invitation", { p_invitation_id: invitation.id }),
        ) as { id: string }[];
        expect(requeued[0].id).toBe(invitation.id);

        const nowClaimable = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(nowClaimable[0].status).toBe("claimed");
      });

      test("requeue_blocked_zvoove_invitation targets exactly one invitation — another blocked invitation is left untouched", async () => {
        const first = await importAndGetApplicant();
        const second = await importAndGetApplicant();
        const invitationOne = await reconcileAndGetInvitation(first.inboundId);
        const invitationTwo = await reconcileAndGetInvitation(second.inboundId);

        const claimOne = expectRpcSuccess(await claimInvitation(invitationOne.id)) as InvitationRow[];
        expectRpcSuccess(
          await client.rpc("finalize_zvoove_invitation_blocked", {
            p_invitation_id: invitationOne.id,
            p_claim_token: claimOne[0].claim_token,
            p_error_code: "invalid_applicant_email",
          }),
        );
        const claimTwo = expectRpcSuccess(await claimInvitation(invitationTwo.id)) as InvitationRow[];
        expectRpcSuccess(
          await client.rpc("finalize_zvoove_invitation_blocked", {
            p_invitation_id: invitationTwo.id,
            p_claim_token: claimTwo[0].claim_token,
            p_error_code: "invalid_applicant_email",
          }),
        );

        expectRpcSuccess(await client.rpc("requeue_blocked_zvoove_invitation", { p_invitation_id: invitationOne.id }));

        const { data: oneAfter } = await client.from("applicant_invitations").select("status").eq("id", invitationOne.id).single();
        expect(oneAfter!.status).toBe("pending");

        const { data: twoAfter } = await client.from("applicant_invitations").select("status").eq("id", invitationTwo.id).single();
        expect(twoAfter!.status).toBe("blocked_data");
      });

      test("requeue_blocked_zvoove_invitation fails closed for a non-blocked invitation", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        // Still 'pending' — never claimed, never blocked.

        const result = await client.rpc("requeue_blocked_zvoove_invitation", { p_invitation_id: invitation.id });

        expectRpcError(result, "P0002");

        const { data } = await client.from("applicant_invitations").select("status").eq("id", invitation.id).single();
        expect(data!.status).toBe("pending");
      });

      test("requeue_blocked_zvoove_invitation fails closed for a nonexistent invitation id", async () => {
        const result = await client.rpc("requeue_blocked_zvoove_invitation", { p_invitation_id: randomUUID() });
        expectRpcError(result, "P0002");
      });
    });

    describe("failed reclaim backoff (zvoove-invitation-failed-reclaim-backoff ticket)", () => {
      test("a freshly-failed invitation cannot be reclaimed immediately", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimAndFailInvitation(invitation.id);

        const immediateRetry = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(immediateRetry).toEqual([]);

        const { data } = await client.from("applicant_invitations").select("status, claim_token").eq("id", invitation.id).single();
        expect(data).toMatchObject({ status: "failed", claim_token: null }); // untouched — never moved to 'claimed'
      });

      test("a failed invitation past the backoff threshold can be reclaimed with a new, different fencing token", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimAndFailInvitation(invitation.id);
        await ageInvitationFailure(invitation.id);

        const retry = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        expect(retry[0].status).toBe("claimed");
        expect(retry[0].claim_token).toBeTruthy();
      });

      test("a failed invitation past the backoff threshold whose applicant is no longer in_progress still cannot be reclaimed (eligibility gate is independent of backoff)", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimAndFailInvitation(invitation.id);
        await ageInvitationFailure(invitation.id);
        await submitApplicant(applicantId);

        const retry = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        expect(retry).toEqual([]);
      });
    });

    describe("claim/reclaim lifecycle eligibility (invitation-lifecycle-eligibility ticket)", () => {
      test("a pending invitation whose applicant submits before claim cannot be claimed", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        expect(invitation.status).toBe("pending");

        await submitApplicant(applicantId);

        const claimAttempt = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(claimAttempt).toEqual([]);

        const { data } = await client.from("applicant_invitations").select("status").eq("id", invitation.id).single();
        expect(data!.status).toBe("pending"); // untouched — never moved to 'claimed'
      });

      test("a failed invitation whose applicant submits before retry cannot be reclaimed", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimAndFailInvitation(invitation.id);

        const { data: statusBefore } = await client.from("applicant_invitations").select("status").eq("id", invitation.id).single();
        expect(statusBefore!.status).toBe("failed");

        // Aged past the failed-reclaim backoff so this test isolates the
        // eligibility gate: the retry below must fail on applicant status
        // alone, not merely because the backoff hasn't elapsed yet (see
        // the "failed reclaim backoff" describe block for that case).
        await ageInvitationFailure(invitation.id);
        await submitApplicant(applicantId);

        const retryAttempt = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(retryAttempt).toEqual([]);

        const { data: statusAfter } = await client.from("applicant_invitations").select("status").eq("id", invitation.id).single();
        expect(statusAfter!.status).toBe("failed"); // permanently unreclaimable, but no new status was introduced
      });

      test("a stale claimed invitation whose applicant submits before reclaim cannot be reclaimed", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimInvitation(invitation.id);
        await ageInvitationClaim(invitation.id);

        await submitApplicant(applicantId);

        const reclaimAttempt = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(reclaimAttempt).toEqual([]);

        const { data } = await client.from("applicant_invitations").select("status, claim_token").eq("id", invitation.id).single();
        expect(data!.status).toBe("claimed"); // left exactly as it was — stale, but no longer reclaimable by anyone
      });
    });

    describe("pre-send ownership check", () => {
      test("reports owned=true, eligible=true for the current legitimate claim of an in_progress applicant (owned_and_eligible)", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attempt = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string }[];

        const owned = expectRpcSuccess(
          await client.rpc("verify_zvoove_invitation_attempt_ownership", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_attempt_id: attempt[0].attempt_id,
          }),
        ) as { owned: boolean; eligible: boolean }[];

        expect(owned[0].owned).toBe(true);
        expect(owned[0].eligible).toBe(true);
      });

      test("reports owned=true, eligible=false when the applicant submits after claim/attempt but before this final check (applicant_no_longer_eligible)", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attempt = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string }[];

        // The exact race the architecture report analyzed: the token was
        // already minted above, and only now does the applicant submit —
        // ownership is still entirely valid (this worker holds the only
        // live claim_token), but the applicant is no longer eligible.
        await submitApplicant(applicantId);

        const verification = expectRpcSuccess(
          await client.rpc("verify_zvoove_invitation_attempt_ownership", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_attempt_id: attempt[0].attempt_id,
          }),
        ) as { owned: boolean; eligible: boolean }[];

        expect(verification[0].owned).toBe(true);
        expect(verification[0].eligible).toBe(false);
      });

      test("reports owned=false once another worker has reclaimed the invitation", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attemptA = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: a[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string }[];

        await ageInvitationClaim(invitation.id);
        await claimInvitation(invitation.id); // Worker B reclaims

        const owned = expectRpcSuccess(
          await client.rpc("verify_zvoove_invitation_attempt_ownership", {
            p_invitation_id: invitation.id,
            p_claim_token: a[0].claim_token,
            p_attempt_id: attemptA[0].attempt_id,
          }),
        ) as { owned: boolean }[];

        expect(owned[0].owned).toBe(false);
      });

      test("reports owned=false for a mismatched attempt id under a valid claim", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        const owned = expectRpcSuccess(
          await client.rpc("verify_zvoove_invitation_attempt_ownership", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_attempt_id: randomUUID(),
          }),
        ) as { owned: boolean }[];

        expect(owned[0].owned).toBe(false);
      });
    });

    describe("attempt + token creation", () => {
      test("creates one attempt row and one recovery token row, linked together, with ~3-day expiry", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        const before = Date.now();
        const attempt = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string; recovery_token_id: string }[];
        const after = Date.now();

        const { data: attemptRow } = await client
          .from("applicant_invitation_attempts")
          .select("id, invitation_id, recovery_token_id, status")
          .eq("id", attempt[0].attempt_id)
          .single();
        expect(attemptRow).toMatchObject({
          invitation_id: invitation.id,
          recovery_token_id: attempt[0].recovery_token_id,
          status: "pending",
        });

        const { data: tokenRow } = await client
          .from("applicant_recovery_tokens")
          .select("id, applicant_id, expires_at, consumed_at")
          .eq("id", attempt[0].recovery_token_id)
          .single();
        expect(tokenRow!.applicant_id).toBe(invitation.applicant_id);
        expect(tokenRow!.consumed_at).toBeNull();
        const expiresAtMs = new Date(tokenRow!.expires_at).getTime();
        const threeDaysMs = 3 * 24 * 60 * 60 * 1000;
        expect(expiresAtMs).toBeGreaterThanOrEqual(before + threeDaysMs - 5000);
        expect(expiresAtMs).toBeLessThanOrEqual(after + threeDaysMs + 5000);
      });

      test("a stale pending attempt is reaped to 'abandoned' (never 'failed') — its token is left fully intact and consumable, and exactly one pending attempt exists afterward", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const hashA = placeholderHash();
        const attemptA = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: a[0].claim_token,
            p_token_hash: hashA,
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string; recovery_token_id: string }[];

        // Simulate: A's process stalled/crashed before finalizing — its
        // true send outcome (did Resend actually deliver email A?) is
        // never confirmed one way or the other. The invitation claim
        // goes stale, B reclaims, and — since A's own attempt/token
        // creation already fully committed — B's own
        // create_zvoove_invitation_attempt call reaps A's now-stale
        // 'pending' attempt (see that RPC's own reap step) and mints its
        // own independent token.
        await ageInvitationClaim(invitation.id);
        await dbPool.query(
          "update public.applicant_invitation_attempts set created_at = now() - interval '1 hour' where id = $1",
          [attemptA[0].attempt_id],
        );
        const b = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attemptB = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: b[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string; recovery_token_id: string }[];

        // Attempt A: reaped to 'abandoned', explicitly never 'failed' —
        // 'failed' would claim a confirmed negative outcome this reap
        // never actually has.
        const { data: attemptARow } = await client
          .from("applicant_invitation_attempts")
          .select("status, error_code, recovery_token_id")
          .eq("id", attemptA[0].attempt_id)
          .single();
        expect(attemptARow!.status).toBe("abandoned");
        expect(attemptARow!.status).not.toBe("failed");
        expect(attemptARow!.error_code).toBe("stale_attempt_abandoned");
        // recovery_token_id itself is completely unchanged.
        expect(attemptARow!.recovery_token_id).toBe(attemptA[0].recovery_token_id);

        expect(attemptB[0].recovery_token_id).not.toBe(attemptA[0].recovery_token_id);

        // A's own token row is untouched — still unconsumed, still there.
        const { data: tokenA } = await client
          .from("applicant_recovery_tokens")
          .select("consumed_at")
          .eq("id", attemptA[0].recovery_token_id)
          .single();
        expect(tokenA!.consumed_at).toBeNull();

        // Exactly one 'pending' attempt exists for this invitation now — B's.
        const { data: pendingAttempts } = await client
          .from("applicant_invitation_attempts")
          .select("id")
          .eq("invitation_id", invitation.id)
          .eq("status", "pending");
        expect(pendingAttempts).toEqual([{ id: attemptB[0].attempt_id }]);

        // A's token remains fully, genuinely consumable through the
        // existing, unmodified recovery mechanism — proving "abandoned"
        // never touched the token's own usability.
        const consumeA = expectRpcSuccess(
          await client.rpc("consume_applicant_recovery_token", {
            p_token_hash: hashA,
            p_new_resume_token_id: randomUUID(),
            p_new_resume_token_hash: placeholderHash(),
          }),
        ) as { resume_token_id: string }[];
        expect(consumeA[0].resume_token_id).toBeTruthy();
      });
    });

    describe("finalization", () => {
      test("success finalize: attempt -> sent, invitation -> sent (terminal), sent_at set, claim released", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attempt = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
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

        const { data: invitationAfter } = await client
          .from("applicant_invitations")
          .select("status, claim_token, claimed_at, sent_at, attempt_count")
          .eq("id", invitation.id)
          .single();
        expect(invitationAfter).toMatchObject({ status: "sent", claim_token: null, claimed_at: null, attempt_count: 1 });
        expect(invitationAfter!.sent_at).toBeTruthy();

        const { data: attemptAfter } = await client
          .from("applicant_invitation_attempts")
          .select("status, resolved_at")
          .eq("id", attempt[0].attempt_id)
          .single();
        expect(attemptAfter!.status).toBe("sent");
        expect(attemptAfter!.resolved_at).toBeTruthy();

        // Terminal: 'sent' is never claimable again, even if somehow aged.
        await ageInvitationClaim(invitation.id);
        const reclaimAttempt = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(reclaimAttempt).toEqual([]);
      });

      test("failure finalize: attempt -> failed, invitation -> failed, claim released, retryable", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attempt = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string }[];

        expectRpcSuccess(
          await client.rpc("finalize_zvoove_invitation_attempt", {
            p_attempt_id: attempt[0].attempt_id,
            p_claim_token: claimed[0].claim_token,
            p_status: "failed",
            p_error_code: "MISSING_SENDER_CONFIG",
          }),
        );

        const { data: invitationAfter } = await client
          .from("applicant_invitations")
          .select("status, claim_token, last_error_code")
          .eq("id", invitation.id)
          .single();
        expect(invitationAfter).toMatchObject({ status: "failed", claim_token: null, last_error_code: "MISSING_SENDER_CONFIG" });

        // Retryable once the failed-reclaim backoff has elapsed (see the
        // "failed reclaim backoff" describe block below for the immediate
        // case) — a fresh claim then succeeds.
        await ageInvitationFailure(invitation.id);
        const retryClaim = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        expect(retryClaim[0].status).toBe("claimed");
      });

      test("finalize rejects an invalid status value", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
        const attempt = expectRpcSuccess(
          await client.rpc("create_zvoove_invitation_attempt", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
            p_token_hash: placeholderHash(),
            p_expires_at: threeDaysFromNow(),
          }),
        ) as { attempt_id: string }[];

        const result = await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: claimed[0].claim_token,
          p_status: "imported",
          p_error_code: null,
        });

        expectRpcError(result, "P0004");
      });
    });

    describe("zvoove_invitation_recipient", () => {
      test("the current claim owner obtains the applicant's email and first name", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        const rows = expectRpcSuccess(
          await client.rpc("zvoove_invitation_recipient", {
            p_invitation_id: invitation.id,
            p_claim_token: claimed[0].claim_token,
          }),
        ) as { email: string; first_name: string }[];

        expect(rows[0].first_name).toBe("Jasin");
        expect(rows[0].email).toMatch(/@example\.invalid$/);
      });

      test("no applicant_id parameter exists to query — an arbitrary/non-Zvoove applicant cannot be resolved through this RPC at all", async () => {
        // Structural, not just behavioral: the RPC only accepts
        // (invitation_id, claim_token) — there is no argument through
        // which any applicant_id, Zvoove-linked or not, could ever be
        // supplied directly. A nonexistent invitation id (standing in
        // for "no such invitation, hence no such derivable applicant")
        // fails exactly like every other not-found case in this file.
        const result = await client.rpc("zvoove_invitation_recipient", {
          p_invitation_id: randomUUID(),
          p_claim_token: randomUUID(),
        });
        expectRpcError(result, "P0002");
      });

      test("a wrong claim token for a genuinely claimed invitation is rejected", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        await claimInvitation(invitation.id);

        const result = await client.rpc("zvoove_invitation_recipient", {
          p_invitation_id: invitation.id,
          p_claim_token: randomUUID(),
        });

        expectRpcError(result, "P0002");
      });

      test("a stale Worker A cannot obtain recipient data after Worker B reclaims", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const a = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        await ageInvitationClaim(invitation.id);
        await claimInvitation(invitation.id); // Worker B reclaims

        const result = await client.rpc("zvoove_invitation_recipient", {
          p_invitation_id: invitation.id,
          p_claim_token: a[0].claim_token,
        });

        expectRpcError(result, "P0002");
      });

      test("an unclaimed (pending) invitation cannot be used to read recipient data", async () => {
        const { inboundId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        // Never claimed — claim_token is null.

        const result = await client.rpc("zvoove_invitation_recipient", {
          p_invitation_id: invitation.id,
          p_claim_token: null,
        });

        expectRpcError(result, "P0002");
      });
    });

    describe("recovery integration — an invitation token is a genuinely usable recovery token", () => {
      test("consume_applicant_recovery_token accepts a T6-issued token and rotates the applicant off the T5 placeholder", async () => {
        const { inboundId, applicantId } = await importAndGetApplicant();
        const invitation = await reconcileAndGetInvitation(inboundId);
        const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];

        // This suite calls the RPC layer directly with a synthetic hash
        // (never a real raw token — see placeholderHash()'s own
        // comment), so it consumes by that same synthetic hash rather
        // than exercising lib/applicants/tokens.ts's real hashing, which
        // is unit-tested separately (token-service.test.ts).
        const hash = placeholderHash();
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitation.id,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: hash,
          p_expires_at: threeDaysFromNow(),
        });

        const { data: before } = await client.from("applicants").select("resume_token_id").eq("id", applicantId).single();
        expect(before!.resume_token_id).toBeNull();

        const newResumeTokenId = randomUUID();
        const consumeResult = expectRpcSuccess(
          await client.rpc("consume_applicant_recovery_token", {
            p_token_hash: hash,
            p_new_resume_token_id: newResumeTokenId,
            p_new_resume_token_hash: placeholderHash(),
          }),
        ) as { resume_token_id: string; redirect_target: string | null }[];

        expect(consumeResult[0].resume_token_id).toBe(newResumeTokenId);
        // null, not 'documents': an invitation must send a first-time
        // applicant through the normal onboarding flow, never straight
        // to Documents.
        expect(consumeResult[0].redirect_target).toBeNull();

        const { data: after } = await client.from("applicants").select("resume_token_id").eq("id", applicantId).single();
        expect(after!.resume_token_id).toBe(newResumeTokenId);

        // Single-use: consuming it again fails.
        const secondConsume = await client.rpc("consume_applicant_recovery_token", {
          p_token_hash: hash,
          p_new_resume_token_id: randomUUID(),
          p_new_resume_token_hash: placeholderHash(),
        });
        expectRpcError(secondConsume, "P0002");
      });
    });

    test("grants: anon cannot execute any T6 RPC or read the new tables", async () => {
      const anon = createTestAnonClient();
      const zeroUuid = "00000000-0000-0000-0000-000000000000";

      const rpcResult = await anon.rpc("claim_zvoove_invitation", { p_id: zeroUuid });
      expect(rpcResult.error?.code).toBe("42501");

      const selectResult = await anon.from("applicant_invitations").select("*").limit(1);
      expect(selectResult.error).not.toBeNull();

      const attemptsSelectResult = await anon.from("applicant_invitation_attempts").select("*").limit(1);
      expect(attemptsSelectResult.error).not.toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // Targeted invitation processing (T-EMAIL-ACTIVATION) — real
  // processInvitationForApplicant() against local Postgres, RPC layer
  // untouched, only "resend" itself mocked (module-level mock declared
  // near the top of this file, shared with the Pipeline E2E block below).
  // Sibling to "zvoove invitation workflow (T6)" — reuses its own
  // helpers (importAndGetApplicant, reconcileAndGetInvitation,
  // submitApplicant, placeholderHash, threeDaysFromNow) via closure.
  // -----------------------------------------------------------------------
  describe("targeted invitation processing (T-EMAIL-ACTIVATION)", () => {
    // The only block inside this outer T4 describe that ever calls real
    // application code (processInvitationForApplicant) rather than the
    // RPC layer directly — so, like the Pipeline E2E block below (see
    // its own header comment), it must shim the app-namespace vars the
    // real createAdminClient() reads (NEXT_PUBLIC_SUPABASE_URL /
    // SUPABASE_SECRET_KEY / SUPABASE_INTERNAL_URL), not just the
    // test-harness TEST_* vars every other describe block already uses.
    // Captured and restored exactly, same discipline, so nothing leaks
    // into the Pipeline E2E block (which runs later, in its own
    // sibling top-level describe) or between this block's own tests.
    const ENV_KEYS_TO_RESTORE = [
      "NEXT_PUBLIC_SUPABASE_URL",
      "SUPABASE_SECRET_KEY",
      "SUPABASE_INTERNAL_URL",
      "RECOVERY_EMAIL_FROM",
      "RESEND_API_KEY",
      "NEXT_PUBLIC_APP_URL",
    ] as const;
    let originalEnv: Record<string, string | undefined> = {};

    beforeAll(() => {
      // Same ordering rationale as the Pipeline E2E block: validate
      // first, before any app-namespace var is touched.
      const testConfig = assertSafeTestEnvironment();

      originalEnv = Object.fromEntries(ENV_KEYS_TO_RESTORE.map((key) => [key, process.env[key]]));

      process.env.NEXT_PUBLIC_SUPABASE_URL = testConfig.supabaseUrl;
      process.env.SUPABASE_SECRET_KEY = testConfig.serviceRoleKey;
      delete process.env.SUPABASE_INTERNAL_URL;
      process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
      process.env.RESEND_API_KEY = "test-key";
      process.env.NEXT_PUBLIC_APP_URL = "https://bewerberbogen.power-people.eu";
    });

    beforeEach(() => {
      // Re-applied before every test, not just once: one test in this
      // block (the "not_configured" case) deletes RESEND_API_KEY
      // inline to exercise that path, and nothing else would otherwise
      // restore it before the next test runs.
      process.env.RECOVERY_EMAIL_FROM = "PowerPeople <onboarding@example.invalid>";
      process.env.RESEND_API_KEY = "test-key";
    });

    afterAll(() => {
      for (const key of ENV_KEYS_TO_RESTORE) {
        const value = originalEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    test("not_configured when email env vars are missing — never reads the applicant, never reconciles", async () => {
      delete process.env.RESEND_API_KEY;
      const { applicantId } = await importAndGetApplicant();

      const result = await processInvitationForApplicant(applicantId);

      expect(result).toEqual({ outcome: "not_configured" });
      const { data } = await client.from("applicant_invitations").select("id").eq("applicant_id", applicantId);
      expect(data).toEqual([]);
    });

    test("not_eligible for a nonexistent applicant id", async () => {
      const result = await processInvitationForApplicant(randomUUID());
      expect(result).toEqual({ outcome: "not_eligible" });
    });

    test("not_eligible for a submitted applicant (Jasin-equivalent) — no invitation is created", async () => {
      const { inboundId, applicantId } = await importAndGetApplicant();
      await submitApplicant(applicantId);

      const result = await processInvitationForApplicant(applicantId);

      expect(result).toEqual({ outcome: "not_eligible" });
      const { data } = await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId);
      expect(data).toEqual([]);
    });

    test("eligible in_progress applicant is reconciled, claimed, and a real send is attempted through the real processor", async () => {
      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-1" }, error: null });
      const { applicantId } = await importAndGetApplicant();

      const result = await processInvitationForApplicant(applicantId);

      expect(result).toEqual({ outcome: "sent" });
      expect(pipelineResendSendMock).toHaveBeenCalledTimes(1);

      const { data } = await client
        .from("applicant_invitations")
        .select("status")
        .eq("applicant_id", applicantId)
        .single();
      expect(data!.status).toBe("sent");
    });

    test("a second, simultaneously eligible applicant becomes pending through the same global reconcile call, but is never claimed/processed/sent by this targeted call", async () => {
      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-2" }, error: null });
      const target = await importAndGetApplicant();
      const other = await importAndGetApplicant();

      const result = await processInvitationForApplicant(target.applicantId);

      expect(result).toEqual({ outcome: "sent" });
      expect(pipelineResendSendMock).toHaveBeenCalledTimes(1); // only the target

      const { data: otherInvitation } = await client
        .from("applicant_invitations")
        .select("status, claim_token")
        .eq("applicant_id", other.applicantId)
        .single();
      expect(otherInvitation!.status).toBe("pending"); // reconciled by the same global call, but never touched further
      expect(otherInvitation!.claim_token).toBeNull();
    });

    test("already_sent on a repeated invocation — no second Resend call, no duplicate attempt", async () => {
      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-3" }, error: null });
      const { applicantId, inboundId } = await importAndGetApplicant();

      const first = await processInvitationForApplicant(applicantId);
      expect(first).toEqual({ outcome: "sent" });

      const second = await processInvitationForApplicant(applicantId);

      expect(second).toEqual({ outcome: "already_sent" });
      expect(pipelineResendSendMock).toHaveBeenCalledTimes(1); // still exactly one real send
      const { data: attempts } = await client
        .from("applicant_invitation_attempts")
        .select("id")
        .eq(
          "invitation_id",
          (await client.from("applicant_invitations").select("id").eq("zvoove_inbound_candidate_id", inboundId).single())
            .data!.id,
        );
      expect(attempts).toHaveLength(1);
    });

    test("a failed invitation remains retryable through the targeted path — preserves the existing processor's own retry semantics", async () => {
      const { applicantId } = await importAndGetApplicant();
      const invitation = await reconcileAndGetInvitation((await client.from("zvoove_inbound_candidates").select("id").eq("applicant_id", applicantId).single()).data!.id);
      const claimed = expectRpcSuccess(await claimInvitation(invitation.id)) as InvitationRow[];
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitation.id,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: placeholderHash(),
          p_expires_at: threeDaysFromNow(),
        }),
      ) as { attempt_id: string }[];
      expectRpcSuccess(
        await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: claimed[0].claim_token,
          p_status: "failed",
          p_error_code: "provider_error",
        }),
      );
      // Past the failed-reclaim backoff (see "failed reclaim backoff"
      // above) — otherwise this worker's own retry would immediately be
      // rejected as not-yet-claimable, not exercising retry semantics.
      await ageInvitationFailure(invitation.id);

      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-retry" }, error: null });
      const result = await processInvitationForApplicant(applicantId);

      expect(result).toEqual({ outcome: "sent" });
    });

    test("stale claimed invitation is reclaimed and sent through the targeted path — preserves the existing processor's own reclaim semantics", async () => {
      const { applicantId } = await importAndGetApplicant();
      const invitation = await reconcileAndGetInvitation((await client.from("zvoove_inbound_candidates").select("id").eq("applicant_id", applicantId).single()).data!.id);
      await claimInvitation(invitation.id);
      await ageInvitationClaim(invitation.id);

      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-stale" }, error: null });
      const result = await processInvitationForApplicant(applicantId);

      expect(result).toEqual({ outcome: "sent" });
    });

    test("a submitted applicant with an existing pending invitation is rejected by the targeted precheck and never sent", async () => {
      // NOTE: this proves the targeted service's own applicant-lifecycle
      // precheck (the first gate in processInvitationForApplicant, run
      // before reconcile/claim/send are ever reached) — not the
      // post-claim/pre-send race the T-EMAIL-SAFETY ticket's own
      // verify_zvoove_invitation_attempt_ownership check exists for.
      // That race is proven elsewhere: see this file's own
      // "reports owned=true, eligible=false when the applicant submits
      // after claim/attempt but before this final check" test in the
      // "pre-send ownership check" describe block above (real DB, real
      // RPC chain) plus processing-service.test.ts's own
      // "applicant_no_longer_eligible when ownership is positively true
      // but the applicant has since submitted" unit test (real branching
      // logic in processZvooveInvitation, RPC responses mocked). This
      // targeted service delegates to that same unmodified function for
      // exactly that reason — it cannot bypass a protection it never
      // reimplements.
      const { applicantId } = await importAndGetApplicant();
      const inboundId = (await client.from("zvoove_inbound_candidates").select("id").eq("applicant_id", applicantId).single()).data!.id;
      await reconcileAndGetInvitation(inboundId);
      await submitApplicant(applicantId);

      const result = await processInvitationForApplicant(applicantId);

      // not_eligible: the applicant lookup at the top of
      // processInvitationForApplicant already rejects a submitted
      // applicant before ever reaching reconcile/claim/send again.
      expect(result).toEqual({ outcome: "not_eligible" });
      expect(pipelineResendSendMock).not.toHaveBeenCalled();
    });

    test("provider failure is surfaced verbatim and finalized failed, exactly like the existing processor", async () => {
      pipelineResendSendMock.mockResolvedValueOnce({ data: null, error: { name: "provider_rejected", message: "no" } });
      const { applicantId } = await importAndGetApplicant();

      const result = await processInvitationForApplicant(applicantId);

      expect(result).toEqual({ outcome: "failed", errorCode: "provider_rejected" });
    });

    test("never invokes Zvoove ingestion — the ingestion checkpoint does not advance, and inbound total does not change", async () => {
      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-no-ingestion" }, error: null });
      const { applicantId } = await importAndGetApplicant();

      const { data: before } = await client.from("zvoove_inbound_checkpoint").select("last_confirmed_to").eq("id", 1).single();
      const { data: inboundBefore } = await client.from("zvoove_inbound_candidates").select("id");

      await processInvitationForApplicant(applicantId);

      const { data: after } = await client.from("zvoove_inbound_checkpoint").select("last_confirmed_to").eq("id", 1).single();
      const { data: inboundAfter } = await client.from("zvoove_inbound_candidates").select("id");

      // A real ingestion call would advance the checkpoint and could
      // discover new rows — a black-box proof this path never calls it,
      // independent of any mock/spy on the ingestion module itself.
      expect(after!.last_confirmed_to).toBe(before!.last_confirmed_to);
      expect(inboundAfter!.length).toBe(inboundBefore!.length);
    });
  });
});

// =========================================================================
// Full pipeline E2E — real T4/T5/T6/T8A TypeScript services against local
// Postgres (Pipeline E2E ticket).
//
// Deliberately appended into this same file, not a new one — same reason
// as every other describe block above: runZvooveOnboardingCycle() calls
// the real runZvooveInboundIngestion(), which claims the SAME
// zvoove_inbound_checkpoint singleton row every describe block above
// already shares. A separate file managing that singleton independently
// races this one whenever Vitest runs both files concurrently (see this
// file's own "zvoove invitation workflow (T6)" describe block comment for
// the exact failure mode this already caused once). Tests *within* one
// file run sequentially, which is what keeps this safe — this block is a
// sibling top-level describe, not nested inside the RPC-level block
// above, because it needs its own env-var/fetch-stub/Resend-mock
// lifecycle that block has no use for.
//
// Unlike every describe block above (which calls the RPC layer directly
// through a plain Supabase client), every test in this block calls the
// real exported TypeScript functions — runZvooveOnboardingCycle,
// consumeApplicantRecovery, and the T8A route's own POST — so this is the
// first place in the suite that proves the actual application code (not
// just the database it sits on) works end to end. Only two true external
// boundaries are ever mocked: the Zvoove HTTP API (via ZvooveFetchStub,
// which delegates every non-Zvoove request — including this file's own
// Supabase/PostgREST traffic — to the real global fetch) and the "resend"
// package (see the module-level vi.mock above). Nothing else — not
// resolvePersonalnummer, not any RPC, not the database client — is ever
// mocked.
// =========================================================================
describe.skipIf(!hasIsolatedTestEnvironment)(
  "zvoove full pipeline — real T4/T5/T6/T8A services against local Postgres (Pipeline E2E)",
  () => {
    let client: SupabaseClient;
    let dbPool: Pool;
    let fetchStub: ZvooveFetchStub;
    // Initialized eagerly (not left undefined until beforeAll runs) so
    // afterAll's restore loop is a safe no-op — never a masking crash —
    // if beforeAll throws before reaching the env-capture step below
    // (e.g. assertSafeTestEnvironment() itself rejects a misconfigured
    // TEST_SUPABASE_URL). Nothing is ever mutated before that capture
    // step runs, so "nothing captured" and "nothing to restore" are
    // always consistent together.
    let originalEnv: Record<string, string | undefined> = {};
    const trackedApplicantIds: string[] = [];
    const trackedResourceIds: string[] = [];

    // Clearly synthetic, never real-looking, values — see this ticket's
    // own requirement. Distinct from every other describe block's own
    // env handling in this file, since this is the only block that ever
    // touches the app-namespace vars at all.
    const SYNTHETIC_APP_ENV: Record<string, string> = {
      NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
      ZVOOVE_API_KEY: "test-only-zvoove-api-key-pipeline-e2e",
      RECOVERY_EMAIL_FROM: "PowerPeople Pipeline Test <onboarding@example.invalid>",
      RESEND_API_KEY: "test-only-resend-api-key-pipeline-e2e",
      ZVOOVE_ONBOARDING_CRON_SECRET: "test-only-onboarding-cron-secret-pipeline-e2e",
    };
    const ENV_KEYS_TO_RESTORE = [
      "NEXT_PUBLIC_SUPABASE_URL",
      "SUPABASE_INTERNAL_URL",
      "SUPABASE_SECRET_KEY",
      ...Object.keys(SYNTHETIC_APP_ENV),
    ];

    beforeAll(() => {
      // Validated FIRST, before any app-namespace var is touched — the
      // approved safety pattern. Client/pool are also constructed here,
      // before the app-namespace mutation below: createTestServiceRoleClient
      // and createTestDatabasePool each call assertSafeTestEnvironment()
      // internally too, and that guard rejects TEST_SUPABASE_URL being
      // same-origin as NEXT_PUBLIC_SUPABASE_URL — which would become true
      // the instant this block copies the validated local URL into the
      // app namespace. Building them first, while the app namespace is
      // still whatever it was before this file ran, sidesteps that
      // entirely; nothing later in this block calls either factory again.
      const testConfig = assertSafeTestEnvironment();
      client = createTestServiceRoleClient();
      dbPool = createTestDatabasePool();

      originalEnv = {};
      for (const key of ENV_KEYS_TO_RESTORE) {
        originalEnv[key] = process.env[key];
      }

      // The approved env-copy pattern: only already-validated localhost
      // values are ever assigned, and SUPABASE_INTERNAL_URL is cleared so
      // it can never win over NEXT_PUBLIC_SUPABASE_URL (see
      // lib/supabase/urls.ts's own fallback order). Never loads
      // .env.local, never prints a secret.
      process.env.NEXT_PUBLIC_SUPABASE_URL = testConfig.supabaseUrl;
      process.env.SUPABASE_SECRET_KEY = testConfig.serviceRoleKey;
      delete process.env.SUPABASE_INTERNAL_URL;

      for (const [key, value] of Object.entries(SYNTHETIC_APP_ENV)) {
        process.env[key] = value;
      }
    });

    afterAll(async () => {
      // Restore semantics are unchanged from the approved pattern when
      // setup succeeded: originalEnv holds every captured key, so this
      // loop restores exactly what beforeAll mutated. When beforeAll
      // failed before capturing anything, originalEnv is still the
      // empty object from its declaration above, so this loop is a
      // correct no-op rather than a crash that would mask the real
      // setup error.
      for (const key of ENV_KEYS_TO_RESTORE) {
        const value = originalEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      // dbPool may never have been constructed if beforeAll failed
      // before reaching createTestDatabasePool() (it is only ever
      // assigned there) — guarded so that failure surfaces as the
      // original setup error, not a secondary "Cannot read properties
      // of undefined" from cleanup.
      if (dbPool) {
        await dbPool.end();
      }
    });

    beforeEach(async () => {
      await dbPool.query("delete from public.zvoove_inbound_checkpoint");
      fetchStub = new ZvooveFetchStub();
      fetchStub.install();
    });

    afterEach(async () => {
      fetchStub.restore();
      // Inbound rows first — they reference applicants via applicant_id
      // (a plain FK, ON DELETE NO ACTION), so they must go before the
      // applicants themselves. Same ordering as every block above.
      if (trackedResourceIds.length > 0) {
        await dbPool.query("delete from public.zvoove_inbound_candidates where zvoove_resource_id = any($1::text[])", [
          trackedResourceIds,
        ]);
        trackedResourceIds.length = 0;
      }
      if (trackedApplicantIds.length > 0) {
        // Cascades to applicant_profiles and zvoove_links (both ON
        // DELETE CASCADE).
        await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [trackedApplicantIds]);
        trackedApplicantIds.length = 0;
      }
    });

    let syntheticIdCounter = 0;
    function nextSyntheticId(): number {
      syntheticIdCounter += 1;
      // Date.now() (~1.7e12) * 1000 + counter stays well under
      // Number.MAX_SAFE_INTEGER (~9e15) and is unique per call within
      // this file's whole run, including across the sequential tests in
      // this block.
      return Date.now() * 1000 + syntheticIdCounter;
    }

    function pipelineEmail(): string {
      return `pipeline-e2e-${Date.now()}-${randomUUID()}@example.invalid`;
    }

    function trackCandidateId(id: number): string {
      const resId = String(id);
      trackedResourceIds.push(resId);
      return resId;
    }

    async function activatePipelinePolling(): Promise<void> {
      expectRpcSuccess(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: new Date().toISOString() }));
    }

    function changelogPage(entries: { candidateId: number; status?: string }[]) {
      return {
        // pageNumber: 0 — the server paginates 0-based (confirmed live,
        // Ticket T8C); every fixture in this file models a single-page
        // result, i.e. the one and only page, which is always page 0.
        metadata: { pageNumber: 0, pageSize: 20, totalPages: 1, totalRecords: entries.length },
        data: entries.map((e) => ({
          candidateId: e.candidateId,
          status: e.status ?? "Inserted",
          lastEditDate: new Date().toISOString(),
        })),
      };
    }

    function emptyChangelogPage() {
      return changelogPage([]);
    }

    type CandidateOverrides = {
      id?: number;
      officeId?: number;
      firstName?: string;
      lastName?: string;
      email?: string | null;
      externalPayrollEmployeeNumber?: number | null;
      phone1?: string | null;
    };

    function pipelineCandidate(overrides: CandidateOverrides = {}) {
      return {
        id: overrides.id ?? nextSyntheticId(),
        officeId: overrides.officeId ?? 100, // seeded office->Mannheim mapping, see 20260917090000
        firstName: overrides.firstName ?? "Pipeline",
        lastName: overrides.lastName ?? "Testcandidate",
        email: overrides.email === undefined ? pipelineEmail() : overrides.email,
        externalPayrollEmployeeNumber:
          overrides.externalPayrollEmployeeNumber === undefined ? nextSyntheticId() : overrides.externalPayrollEmployeeNumber,
        address: { phone1: overrides.phone1 === undefined ? "0151-0000000" : overrides.phone1 },
      };
    }

    /**
     * Extracts the raw recovery token from the rendered invitation
     * email's HTML body — the only place the real invitation URL is
     * ever observable in this test (sendZvooveInvitationEmail
     * deliberately never logs it). In-memory only, never logged.
     */
    function extractRecoveryToken(html: string): string {
      const match = html.match(/\/onboarding\/recover\/([^"'&<\s]+)/);
      if (!match) {
        throw new Error("[pipeline e2e] invitation email HTML did not contain a recovery URL");
      }
      return decodeURIComponent(match[1]);
    }

    type InboundRow = {
      id: string;
      zvoove_resource_id: string;
      status: string;
      applicant_id: string | null;
      claim_token: string | null;
      claimed_at: string | null;
      consecutive_not_found_count: number;
      first_not_found_at: string | null;
    };

    async function getInboundByResourceId(resourceId: string): Promise<InboundRow> {
      const { data } = await client
        .from("zvoove_inbound_candidates")
        .select(
          "id, zvoove_resource_id, status, applicant_id, claim_token, claimed_at, consecutive_not_found_count, first_not_found_at",
        )
        .eq("zvoove_resource_id", resourceId)
        .single();
      return data as InboundRow;
    }

    describe("happy path", () => {
      test("real runZvooveOnboardingCycle() imports a synthetic candidate, sends an invitation by real sendZvooveInvitationEmail(), and the generated token is genuinely consumable exactly once by real consumeApplicantRecovery()", async () => {
        await activatePipelinePolling();

        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);
        const candidateEmail = pipelineEmail();
        const externalPayrollEmployeeNumber = nextSyntheticId();

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, {
          status: 200,
          body: pipelineCandidate({ id: candidateId, email: candidateEmail, externalPayrollEmployeeNumber }),
        });
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-happy-path" }, error: null });

        const summary = await runZvooveOnboardingCycle();
        expect(summary.ingestion.status).toBe("completed");
        expect(summary.processing.status).toBe("completed");
        expect(summary.invitations.status).toBe("completed");

        const inbound = await getInboundByResourceId(resourceId);
        expect(inbound).toMatchObject({
          status: "imported",
          claim_token: null,
          claimed_at: null,
          consecutive_not_found_count: 0,
          first_not_found_at: null,
        });
        const applicantId = inbound.applicant_id!;
        trackedApplicantIds.push(applicantId);

        const { data: link } = await client
          .from("zvoove_links")
          .select("resource_type, personalnummer, zvoove_resource_id, applicant_id, branch")
          .eq("applicant_id", applicantId)
          .single();
        expect(link).toMatchObject({
          resource_type: "candidate",
          personalnummer: String(externalPayrollEmployeeNumber),
          zvoove_resource_id: resourceId,
          applicant_id: applicantId,
          branch: "Mannheim",
        });

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);

        const { data: profile } = await client
          .from("applicant_profiles")
          .select("first_name, last_name, branch")
          .eq("applicant_id", applicantId)
          .single();
        expect(profile).toEqual({ first_name: "Pipeline", last_name: "Testcandidate", branch: "Mannheim" });

        const { data: invitation } = await client
          .from("applicant_invitations")
          .select("id, applicant_id, status, sent_at, claim_token")
          .eq("applicant_id", applicantId)
          .single();
        expect(invitation).toMatchObject({ applicant_id: applicantId, status: "sent", claim_token: null });
        expect(invitation!.sent_at).toBeTruthy();

        const { data: attempts } = await client
          .from("applicant_invitation_attempts")
          .select("id, status, resolved_at, recovery_token_id")
          .eq("invitation_id", invitation!.id);
        expect(attempts).toHaveLength(1);
        expect(attempts![0].status).toBe("sent");
        expect(attempts![0].resolved_at).toBeTruthy();

        expect(pipelineResendSendMock).toHaveBeenCalledTimes(1);
        const [payload] = pipelineResendSendMock.mock.calls[0];
        expect(payload.to).toBe(candidateEmail.toLowerCase());

        const rawToken = extractRecoveryToken(payload.html);

        const firstConsume = await consumeApplicantRecovery(rawToken);
        expect(firstConsume.success).toBe(true);
        if (!firstConsume.success) throw new Error("unreachable");
        expect(firstConsume.redirectTarget).toBeNull();

        const { data: applicantAfter } = await client
          .from("applicants")
          .select("resume_token_id")
          .eq("id", applicantId)
          .single();
        expect(applicantAfter!.resume_token_id).toBe(firstConsume.resumeTokenId);

        const secondConsume = await consumeApplicantRecovery(rawToken);
        expect(secondConsume.success).toBe(false);
      });
    });

    describe("failure / idempotency scenarios", () => {
      test("A. duplicate changelog event: the same candidate appearing twice in one page creates no duplicate inbound row, applicant, or invitation", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(
          0,
          changelogPage([
            { candidateId },
            { candidateId },
          ]),
        );
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-a" }, error: null });

        await runZvooveOnboardingCycle();

        const { data: inboundRows } = await client
          .from("zvoove_inbound_candidates")
          .select("id, applicant_id")
          .eq("zvoove_resource_id", resourceId);
        expect(inboundRows).toHaveLength(1);
        const applicantId = inboundRows![0].applicant_id!;
        trackedApplicantIds.push(applicantId);

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);

        const { data: invitationRows } = await client
          .from("applicant_invitations")
          .select("id")
          .eq("applicant_id", applicantId);
        expect(invitationRows).toHaveLength(1);
      });

      test("B. repeated cycle after successful import/send: no duplicate applicant, already-sent invitation is not re-sent, Resend call count stays at one", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-b-1" }, error: null });

        await runZvooveOnboardingCycle();
        const inboundAfterFirst = await getInboundByResourceId(resourceId);
        const applicantId = inboundAfterFirst.applicant_id!;
        trackedApplicantIds.push(applicantId);

        // Second tick: steady state — nothing new in the changelog, and
        // the candidate would still resolve successfully if re-fetched
        // (it never should be, since it's no longer discovered/
        // processing_failed/import_failed, but the fixture is left
        // configured so a wrongful re-fetch would still return 200
        // rather than crashing the stub and masking the real assertion).
        fetchStub.setChangelogPage(0, emptyChangelogPage());
        await runZvooveOnboardingCycle();

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);

        const { data: invitation } = await client
          .from("applicant_invitations")
          .select("status")
          .eq("applicant_id", applicantId)
          .single();
        expect(invitation!.status).toBe("sent");

        expect(pipelineResendSendMock).toHaveBeenCalledTimes(1);
      });

      test("C. missing externalPayrollEmployeeNumber: status becomes personalnummer_unresolved, no applicant/invitation/email", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, {
          status: 200,
          body: pipelineCandidate({ id: candidateId, externalPayrollEmployeeNumber: null }),
        });

        await runZvooveOnboardingCycle();

        const inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("personalnummer_unresolved");
        expect(inbound.applicant_id).toBeNull();

        const { data: links } = await client.from("zvoove_links").select("id").eq("zvoove_resource_id", resourceId);
        expect(links).toHaveLength(0);
        expect(pipelineResendSendMock).not.toHaveBeenCalled();
      });

      test("D. missing/invalid email: status becomes email_missing (Tickets 2-5 — retryable, not an admin-blocked data problem), no applicant/invitation/email", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId, email: null }) });

        await runZvooveOnboardingCycle();

        const inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("email_missing");
        expect(inbound.applicant_id).toBeNull();
        expect(pipelineResendSendMock).not.toHaveBeenCalled();
      });

      test("E. email provider failure then retry: first attempt recorded failed and retryable, a later pass mints a NEW attempt/token that succeeds, exactly one applicant throughout", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        pipelineResendSendMock.mockResolvedValueOnce({ data: null, error: { name: "pipeline_e2e_provider_failure" } });

        await runZvooveOnboardingCycle();

        const inbound = await getInboundByResourceId(resourceId);
        const applicantId = inbound.applicant_id!;
        trackedApplicantIds.push(applicantId);

        const { data: invitationAfterFailure } = await client
          .from("applicant_invitations")
          .select("id, status, claim_token")
          .eq("applicant_id", applicantId)
          .single();
        expect(invitationAfterFailure!.status).toBe("failed");
        expect(invitationAfterFailure!.claim_token).toBeNull();

        const { data: attemptsAfterFailure } = await client
          .from("applicant_invitation_attempts")
          .select("id, status, recovery_token_id")
          .eq("invitation_id", invitationAfterFailure!.id);
        expect(attemptsAfterFailure).toHaveLength(1);
        const failedAttempt = attemptsAfterFailure![0];
        expect(failedAttempt.status).toBe("failed");

        // Past the failed-reclaim backoff (zvoove_invitation_failed_
        // backoff_threshold) — otherwise this retry pass would find the
        // row not-yet-claimable and this test would prove nothing about
        // retry semantics.
        await dbPool.query("update public.applicant_invitations set last_attempted_at = now() - interval '1 hour' where id = $1", [
          invitationAfterFailure!.id,
        ]);

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-e-retry" }, error: null });
        await runZvooveOnboardingCycle();

        const { data: invitationAfterRetry } = await client
          .from("applicant_invitations")
          .select("status")
          .eq("id", invitationAfterFailure!.id)
          .single();
        expect(invitationAfterRetry!.status).toBe("sent");

        const { data: attemptsAfterRetry } = await client
          .from("applicant_invitation_attempts")
          .select("id, status, recovery_token_id")
          .eq("invitation_id", invitationAfterFailure!.id);
        expect(attemptsAfterRetry).toHaveLength(2);

        // The original failed attempt remains, as history, untouched.
        const stillPresentFailedAttempt = attemptsAfterRetry!.find((a) => a.id === failedAttempt.id);
        expect(stillPresentFailedAttempt?.status).toBe("failed");

        // Exactly one OTHER attempt exists — a genuinely new attempt,
        // never a resend of the same one — and it's the one that
        // succeeded.
        const newAttempts = attemptsAfterRetry!.filter((a) => a.id !== failedAttempt.id);
        expect(newAttempts).toHaveLength(1);
        expect(newAttempts[0].status).toBe("sent");

        // Genuinely a new attempt/token, proven by comparing the
        // recovery_token_id row reference (never the raw token itself,
        // which this suite never logs or exposes).
        expect(newAttempts[0].recovery_token_id).not.toBe(failedAttempt.recovery_token_id);

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);
        expect(pipelineResendSendMock).toHaveBeenCalledTimes(2);
      });

      test("F. candidate 404 below threshold: streak increments without prematurely reaching candidate_not_found", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 404 });

        await runZvooveOnboardingCycle();
        let inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("processing_failed");
        expect(inbound.consecutive_not_found_count).toBe(1);
        expect(inbound.first_not_found_at).toBeTruthy();

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        await runZvooveOnboardingCycle();
        inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("processing_failed");
        expect(inbound.consecutive_not_found_count).toBe(2);
      });

      test("G. candidate 404 threshold: >=6 confirmed 404s AND >=30 minutes elapsed (driven through the real service, backdated without a real wait) reaches candidate_not_found and the row is no longer normally claimable", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 404 });

        // Observation 1 (real service) — establishes first_not_found_at.
        await runZvooveOnboardingCycle();

        // Test-only privileged backdate of first_not_found_at so the
        // >=30-minute leg of the threshold is already satisfied — never
        // a real 30-minute wait. Every subsequent 404 OBSERVATION is
        // still driven through the real processing service; only the
        // elapsed-time clock is pre-set.
        await dbPool.query(
          "update public.zvoove_inbound_candidates set first_not_found_at = now() - interval '40 minutes' where zvoove_resource_id = $1",
          [resourceId],
        );

        // Observations 2-6 (real service each time).
        for (let i = 0; i < 5; i++) {
          fetchStub.setChangelogPage(0, emptyChangelogPage());
          await runZvooveOnboardingCycle();
        }

        const inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("candidate_not_found");
        expect(inbound.consecutive_not_found_count).toBeGreaterThanOrEqual(6);
        expect(inbound.claim_token).toBeNull();

        // No longer normally claimable: a further cycle must not even
        // ask Zvoove about this candidate again (fetchStub throws
        // loudly on any unconfigured candidate request, so simply not
        // configuring a fixture for it here and asserting the row is
        // unchanged proves it was never re-claimed).
        fetchStub.clearCandidate(resourceId);
        fetchStub.setChangelogPage(0, emptyChangelogPage());
        await runZvooveOnboardingCycle();

        const inboundAfter = await getInboundByResourceId(resourceId);
        expect(inboundAfter.status).toBe("candidate_not_found");
        expect(inboundAfter.consecutive_not_found_count).toBe(inbound.consecutive_not_found_count);
      });

      test("H. candidate_not_found requeue/recovery via the targeted service-role RPC: candidate GET then succeeds, the real pipeline imports normally, streak fields reset, no duplicate applicant", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 404 });
        await runZvooveOnboardingCycle();
        await dbPool.query(
          "update public.zvoove_inbound_candidates set first_not_found_at = now() - interval '40 minutes' where zvoove_resource_id = $1",
          [resourceId],
        );
        for (let i = 0; i < 5; i++) {
          fetchStub.setChangelogPage(0, emptyChangelogPage());
          await runZvooveOnboardingCycle();
        }
        const blocked = await getInboundByResourceId(resourceId);
        expect(blocked.status).toBe("candidate_not_found");

        expectRpcSuccess(
          await client.rpc("zvoove_inbound_requeue_candidate_not_found", { p_id: blocked.id }),
        );

        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        fetchStub.setChangelogPage(0, emptyChangelogPage());
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-h" }, error: null });
        await runZvooveOnboardingCycle();

        const recovered = await getInboundByResourceId(resourceId);
        expect(recovered.status).toBe("imported");
        expect(recovered.consecutive_not_found_count).toBe(0);
        expect(recovered.first_not_found_at).toBeNull();
        const applicantId = recovered.applicant_id!;
        trackedApplicantIds.push(applicantId);

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);
      });

      test("I. transient non-404 Zvoove failure preserves the existing not-found streak untouched — never increments, never resets", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 404 });
        await runZvooveOnboardingCycle();
        const afterFirst404 = await getInboundByResourceId(resourceId);
        expect(afterFirst404.consecutive_not_found_count).toBe(1);

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        fetchStub.setCandidate(resourceId, { status: 500 });
        await runZvooveOnboardingCycle();

        const afterTransient = await getInboundByResourceId(resourceId);
        expect(afterTransient.status).toBe("processing_failed");
        expect(afterTransient.consecutive_not_found_count).toBe(1);
        expect(afterTransient.first_not_found_at).toBe(afterFirst404.first_not_found_at);
      });

      test("J. concurrent/overlapping cycles: two runZvooveOnboardingCycle() calls initiated together are safe and idempotent regardless of whether the second one contends for the ingestion lease or acquires it cleanly after the first releases", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        pipelineResendSendMock.mockResolvedValue({ data: { id: "msg-j" }, error: null });

        // Genuinely overlapping, not serialized: Promise.all invokes both
        // async functions synchronously up to each one's own first await
        // (the ingestion-lease RPC call) before either resolves, so
        // neither cycle waits for the other to finish before starting.
        const [summaryA, summaryB] = await Promise.all([runZvooveOnboardingCycle(), runZvooveOnboardingCycle()]);

        // Two interleavings are BOTH legitimate here, and this test
        // cannot deterministically force one over the other without a
        // timing hack it must not introduce:
        //   (a) A acquires the lease; B's own acquire attempt lands
        //       while A still holds it -> A "completed", B "lease_busy".
        //   (b) A acquires, completes, and releases the lease (a
        //       successful run intentionally releases it by advancing
        //       the checkpoint — see zvoove_inbound_advance_checkpoint
        //       in lib/zvoove/inbound/ingestion-service.ts) before B's
        //       own acquire attempt ever lands -> BOTH "completed".
        // Neither is a fencing failure, and this test does not claim to
        // prove simultaneous lease contention — only that both legal
        // outcomes are safe. What it asserts instead: no stage of
        // either cycle ever throws, every ingestion outcome is one of
        // the two legitimate values above (never "not_activated" —
        // polling is activated for this test — and never "failed",
        // which would mean a genuine, unexpected error), and the end
        // state after both cycles finish is fully idempotent regardless
        // of which interleaving actually occurred.
        for (const summary of [summaryA, summaryB]) {
          expect(summary.processing.status).toBe("completed");
          expect(summary.invitations.status).toBe("completed");

          expect(summary.ingestion.status).toBe("completed");
          if (summary.ingestion.status !== "completed") {
            throw new Error("unreachable — asserted above");
          }
          expect(["completed", "lease_busy"]).toContain(summary.ingestion.result.outcome);
        }

        // Idempotent end state, regardless of which interleaving above
        // actually occurred.
        const { data: inboundRows } = await client
          .from("zvoove_inbound_candidates")
          .select("id, status, applicant_id, claim_token, claimed_at")
          .eq("zvoove_resource_id", resourceId);
        expect(inboundRows).toHaveLength(1);
        const inbound = inboundRows![0];
        expect(inbound.status).toBe("imported");
        expect(inbound.claim_token).toBeNull();
        expect(inbound.claimed_at).toBeNull();
        const applicantId = inbound.applicant_id!;
        trackedApplicantIds.push(applicantId);

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);

        const { data: linkRows } = await client
          .from("zvoove_links")
          .select("id")
          .eq("applicant_id", applicantId);
        expect(linkRows).toHaveLength(1);

        const { data: invitationRows } = await client
          .from("applicant_invitations")
          .select("id, status, claim_token")
          .eq("applicant_id", applicantId);
        expect(invitationRows).toHaveLength(1);
        expect(invitationRows![0].status).toBe("sent");
        expect(invitationRows![0].claim_token).toBeNull();

        expect(pipelineResendSendMock).toHaveBeenCalledTimes(1);

        // No stale ingestion lease remains either — whichever cycle
        // acquired it last released it cleanly.
        const { data: checkpointRow } = await client
          .from("zvoove_inbound_checkpoint")
          .select("ingestion_claim_token")
          .eq("id", 1)
          .single();
        expect(checkpointRow!.ingestion_claim_token).toBeNull();
      });
    });

    // ---------------------------------------------------------------------
    // T0 boundary — initial window (T8B Part 2, minimal design)
    //
    // Exercises the real runZvooveInboundIngestion() directly (rather than
    // the full runZvooveOnboardingCycle()) — the T0 boundary is purely a
    // T4/ingestion concern, and testing it directly here keeps these tests
    // fast and keeps them from needing to reason about T5/T6 at all.
    //
    // Primary invariant throughout: the exact `From` query parameter this
    // suite's own ZvooveFetchStub actually received — read back via
    // fetchStub.calls, which records the full path+query string of every
    // real (stubbed) request. Nothing here builds correctness around
    // interpreting lastEditDate — the production code never reads it for
    // this purpose either.
    // ---------------------------------------------------------------------
    describe("T0 boundary — initial window (T8B Part 2)", () => {
      function lastRequestedFrom(): number {
        const lastCall = fetchStub.calls[fetchStub.calls.length - 1];
        const url = new URL(`https://api.zvoove.cloud${lastCall.path}`);
        const from = url.searchParams.get("From");
        if (!from) throw new Error("[T0 boundary test] no From parameter on the last recorded request");
        return new Date(from).getTime();
      }

      test("the first ingestion request after activation starts exactly at T0, and a candidate discovered under it is processed normally", async () => {
        const t0 = new Date().toISOString();
        expectRpcSuccess(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: t0 }));

        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);
        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });

        const outcome = await runZvooveInboundIngestion();
        expect(outcome.outcome).toBe("completed");
        expect(lastRequestedFrom()).toBe(new Date(t0).getTime());

        // Exact-T0 / post-T0 distinction collapses to the same case here
        // by design: nothing in the production code branches on the
        // fixture's own lastEditDate value, only on the query's own From
        // boundary (asserted above) and the entry's status. This single
        // test therefore also covers "a post-T0 fixture remains
        // processable" and "an exact-T0 fixture remains processable" —
        // there is no separate code path between them to exercise.
        const inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("discovered");
      });

      test("a failed first attempt does not advance the checkpoint or set initial_window_completed_at — the retry starts at the same T0", async () => {
        const t0 = new Date().toISOString();
        expectRpcSuccess(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: t0 }));

        fetchStub.setChangelogPageStatus(0, 500);
        const firstAttempt = await runZvooveInboundIngestion();
        expect(firstAttempt.outcome).toBe("failed");

        const { data: afterFirst } = await client
          .from("zvoove_inbound_checkpoint")
          .select("last_confirmed_to, initial_window_completed_at")
          .eq("id", 1)
          .single();
        expect(sameInstant(afterFirst!.last_confirmed_to, t0)).toBe(true);
        expect(afterFirst!.initial_window_completed_at).toBeNull();

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        const secondAttempt = await runZvooveInboundIngestion();
        expect(secondAttempt.outcome).toBe("completed");
        expect(lastRequestedFrom()).toBe(new Date(t0).getTime());
      });

      test("restart-equivalent: repeated failed attempts before any success still leave the checkpoint at T0, and the eventual success still starts exactly at T0", async () => {
        const t0 = new Date().toISOString();
        expectRpcSuccess(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: t0 }));

        // Nothing in runZvooveInboundIngestion() relies on any in-process
        // state carried between calls (a fresh createAdminClient() is
        // constructed every call) — repeated calls here are exactly
        // equivalent to a scheduler retrying across process restarts.
        for (let i = 0; i < 3; i++) {
          fetchStub.setChangelogPageStatus(0, 500);
          const attempt = await runZvooveInboundIngestion();
          expect(attempt.outcome).toBe("failed");
        }

        const { data: stillAtT0 } = await client
          .from("zvoove_inbound_checkpoint")
          .select("last_confirmed_to, initial_window_completed_at")
          .eq("id", 1)
          .single();
        expect(sameInstant(stillAtT0!.last_confirmed_to, t0)).toBe(true);
        expect(stillAtT0!.initial_window_completed_at).toBeNull();

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        const success = await runZvooveInboundIngestion();
        expect(success.outcome).toBe("completed");
        expect(lastRequestedFrom()).toBe(new Date(t0).getTime());
      });

      test("after the first successful advancement, the next ingestion run (equally valid as a same-process tick or a restarted process) uses the normal 5-minute overlap", async () => {
        const t0 = new Date().toISOString();
        expectRpcSuccess(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: t0 }));

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        const first = await runZvooveInboundIngestion();
        expect(first.outcome).toBe("completed");
        if (first.outcome !== "completed") throw new Error("unreachable — asserted above");
        const advancedTo = first.advancedTo;

        fetchStub.setChangelogPage(0, emptyChangelogPage());
        const second = await runZvooveInboundIngestion();
        expect(second.outcome).toBe("completed");

        const expectedFrom = new Date(advancedTo).getTime() - 5 * 60 * 1000;
        expect(lastRequestedFrom()).toBe(expectedFrom);
      });

      test("concurrent first-ever ingestion cycles: existing lease fencing still applies, and initial_window_completed_at is established exactly once — no assertion on which call wins", async () => {
        const t0 = new Date().toISOString();
        expectRpcSuccess(await client.rpc("zvoove_inbound_activate_polling", { p_activated_at: t0 }));
        fetchStub.setChangelogPage(0, emptyChangelogPage());

        const [a, b] = await Promise.all([runZvooveInboundIngestion(), runZvooveInboundIngestion()]);

        // Contractual invariant only, exactly matching this file's own
        // Scenario J reasoning — never which specific call wins.
        for (const outcome of [a, b]) {
          expect(["completed", "lease_busy"]).toContain(outcome.outcome);
        }
        expect([a.outcome, b.outcome].filter((o) => o === "completed").length).toBeGreaterThanOrEqual(1);

        const { data } = await client
          .from("zvoove_inbound_checkpoint")
          .select("initial_window_completed_at, ingestion_claim_token")
          .eq("id", 1)
          .single();
        expect(data!.initial_window_completed_at).toBeTruthy();
        expect(data!.ingestion_claim_token).toBeNull();
      });

      test("duplicate overlap after the first success still yields no duplicate candidate row, applicant, or invitation", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-t0-dup" }, error: null });

        await runZvooveOnboardingCycle();
        const afterFirst = await getInboundByResourceId(resourceId);
        expect(afterFirst.status).toBe("imported");
        const applicantId = afterFirst.applicant_id!;
        trackedApplicantIds.push(applicantId);

        // A later, normal-overlap tick that re-observes the same
        // candidate (the real steady-state overlap window, now that
        // initial_window_completed_at is set) must remain fully
        // idempotent — this is the pre-existing T4/T5/T6 guarantee,
        // re-verified specifically under the new two-phase windowing.
        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        await runZvooveOnboardingCycle();

        const { data: inboundRows } = await client
          .from("zvoove_inbound_candidates")
          .select("id")
          .eq("zvoove_resource_id", resourceId);
        expect(inboundRows).toHaveLength(1);

        const { data: applicantRows } = await client.from("applicants").select("id").eq("id", applicantId);
        expect(applicantRows).toHaveLength(1);

        const { data: invitationRows } = await client
          .from("applicant_invitations")
          .select("id, status")
          .eq("applicant_id", applicantId);
        expect(invitationRows).toHaveLength(1);
        expect(invitationRows![0].status).toBe("sent");
        expect(pipelineResendSendMock).toHaveBeenCalledTimes(1);
      });
    });

    describe("T8A internal route — real cycle, not mocked", () => {
      function buildRequest(authorization?: string): Request {
        const headers = new Headers();
        if (authorization !== undefined) headers.set("authorization", authorization);
        return new Request("http://127.0.0.1:3000/api/internal/zvoove-onboarding/run", { method: "POST", headers });
      }

      test("valid bearer secret reaches the real cycle and the returned status/body match the real classification", async () => {
        await activatePipelinePolling();
        const candidateId = nextSyntheticId();
        const resourceId = trackCandidateId(candidateId);

        fetchStub.setChangelogPage(0, changelogPage([{ candidateId }]));
        fetchStub.setCandidate(resourceId, { status: 200, body: pipelineCandidate({ id: candidateId }) });
        pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-route" }, error: null });

        const response = await postZvooveOnboardingRun(
          buildRequest(`Bearer ${SYNTHETIC_APP_ENV.ZVOOVE_ONBOARDING_CRON_SECRET}`),
        );
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.ingestion.status).toBe("completed");
        expect(body.processing.status).toBe("completed");
        expect(body.invitations.status).toBe("completed");

        const inbound = await getInboundByResourceId(resourceId);
        expect(inbound.status).toBe("imported");
        trackedApplicantIds.push(inbound.applicant_id!);
      });

      test("invalid bearer secret is rejected with 401 and the real cycle never runs (Zvoove is never called)", async () => {
        const response = await postZvooveOnboardingRun(buildRequest("Bearer wrong-value"));
        expect(response.status).toBe(401);
        expect(fetchStub.calls).toHaveLength(0);
      });
    });
  },
);

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove inbound processing — anon/authenticated denial", () => {
  test("anon cannot select from the checkpoint or candidate tables", async () => {
    const anon = createTestAnonClient();
    const checkpointResult = await anon.from("zvoove_inbound_checkpoint").select("*").limit(1);
    expect(checkpointResult.error).not.toBeNull();
    const candidatesResult = await anon.from("zvoove_inbound_candidates").select("*").limit(1);
    expect(candidatesResult.error).not.toBeNull();
  });
});
