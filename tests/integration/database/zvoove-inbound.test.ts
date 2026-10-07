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
import { processInvitationForApplicant } from "@/lib/zvoove/invitation/targeted-processing-service";
import { ZvooveFetchStub } from "../e2e/helpers/zvoove-fetch-stub";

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

    // Since the discovery-safety migration the legacy discover RPCs record
    // new candidates as awaiting_release (reason 'legacy_path') so that an
    // old build, or a revived changelog path, can never auto-onboard anyone.
    // The tests below exercise the DOWNSTREAM state machine (claim, finalize,
    // import, invitation), which starts from a pipeline-ready row — so this
    // fixture helper promotes the freshly staged row to 'discovered'. The
    // staging behavior itself is asserted in the discovery-safety describe.
    if (result[0].status === "awaiting_release") {
      await dbPool.query(
        "update public.zvoove_inbound_candidates set status = 'discovered', staged_reason = null, staged_at = null where id = $1",
        [result[0].id],
      );
      result[0].status = "discovered";
    }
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
      // Legacy discover RPC: since the discovery-safety migration a newly
      // recorded candidate is held for review, never auto-processed.
      expect(rows[0]).toMatchObject({ zvoove_resource_id: resourceId, status: "awaiting_release" });
      trackedCandidateIds.push((rows[0] as unknown as { id: string }).id);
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

    test("never touches the changelog checkpoint (targeted processing is invitation-only)", async () => {
      pipelineResendSendMock.mockResolvedValueOnce({ data: { id: "msg-targeted-no-ingestion" }, error: null });
      const { applicantId } = await importAndGetApplicant();

      const { data: before } = await client.from("zvoove_inbound_checkpoint").select("last_confirmed_to").eq("id", 1).single();

      await processInvitationForApplicant(applicantId);

      const { data: after } = await client.from("zvoove_inbound_checkpoint").select("last_confirmed_to").eq("id", 1).single();

      // The checkpoint only ever moves through the (retired) changelog
      // ingestion; invitation processing must leave it exactly as it was.
      // (A global inbound row-count comparison used to sit here too; it also
      // counted rows other test files insert concurrently.)
      expect(after!.last_confirmed_to).toBe(before!.last_confirmed_to);
    });
  });
});

// =========================================================================
// Discovery safety — continuity, staging (awaiting_release / dismissed),
// release / dismiss, and the invitation gate. Real discovery cycle, real
// import/invitation services and real Postgres; only the Zvoove HTTP API
// (ZvooveFetchStub) and the "resend" package are stubbed.
//
// Lives in this file for the same reason the other global-state describe
// blocks do: it mutates singleton state (zvoove_discovery_state) and runs
// sweeps whose begin step is global, so it must never run concurrently
// with another file doing the same. Tests within one file run sequentially.
// =========================================================================
describe.skipIf(!hasIsolatedTestEnvironment)("zvoove discovery safety — continuity, staging and the invitation gate", () => {
  let client: SupabaseClient;
  let anonClient: SupabaseClient;
  let dbPool: Pool;
  let fetchStub: ZvooveFetchStub;
  let originalEnv: Record<string, string | undefined> = {};
  let mannheimOfficeEmail: string;
  let mannheimOfficeUserId: string;
  let hannoverOfficeEmail: string;
  let hannoverOfficeUserId: string;
  const trackedResourceIds: string[] = [];
  const trackedApplicantIds: string[] = [];

  const SYNTHETIC_APP_ENV: Record<string, string> = {
    NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
    ZVOOVE_API_KEY: "test-only-zvoove-api-key-discovery-safety",
    RECOVERY_EMAIL_FROM: "PowerPeople Discovery Safety Test <onboarding@example.invalid>",
    RESEND_API_KEY: "test-only-resend-api-key-discovery-safety",
  };
  const ENV_KEYS_TO_RESTORE = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_INTERNAL_URL",
    "SUPABASE_SECRET_KEY",
    ...Object.keys(SYNTHETIC_APP_ENV),
  ];

  beforeAll(async () => {
    // Order matters here exactly as in the other app-level blocks: validate,
    // build the clients while the app namespace is untouched, then copy the
    // validated local values into the app namespace.
    const testConfig = assertSafeTestEnvironment();
    client = createTestServiceRoleClient();
    anonClient = createTestAnonClient();
    dbPool = createTestDatabasePool();

    originalEnv = {};
    for (const key of ENV_KEYS_TO_RESTORE) {
      originalEnv[key] = process.env[key];
    }
    process.env.NEXT_PUBLIC_SUPABASE_URL = testConfig.supabaseUrl;
    process.env.SUPABASE_SECRET_KEY = testConfig.serviceRoleKey;
    delete process.env.SUPABASE_INTERNAL_URL;
    for (const [key, value] of Object.entries(SYNTHETIC_APP_ENV)) {
      process.env[key] = value;
    }

    mannheimOfficeEmail = generateSyntheticOfficeEmail();
    hannoverOfficeEmail = generateSyntheticOfficeEmail();
    mannheimOfficeUserId = (
      await ensureTestOfficeUser(client, { email: mannheimOfficeEmail, password: "Test-Password-1!", branch: "Mannheim" })
    ).userId;
    hannoverOfficeUserId = (
      await ensureTestOfficeUser(client, { email: hannoverOfficeEmail, password: "Test-Password-1!", branch: "Hannover" })
    ).userId;
  });

  afterAll(async () => {
    for (const key of ENV_KEYS_TO_RESTORE) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (client && mannheimOfficeEmail) await deleteTestOfficeUser(client, mannheimOfficeEmail);
    if (client && hannoverOfficeEmail) await deleteTestOfficeUser(client, hannoverOfficeEmail);
    if (dbPool) await dbPool.end();
  });

  beforeEach(async () => {
    pipelineResendSendMock.mockReset();
    pipelineResendSendMock.mockResolvedValue({ data: { id: "msg-discovery-safety" }, error: null });
    await dbPool.query(
      `update public.zvoove_discovery_state
          set last_successful_sweep_started_at = null, last_successful_sweep_finished_at = null,
              continuity_established_at = null, last_sweep_started_at = null,
              last_failure_at = null, last_failure_code = null
        where id = 1`,
    );
    await dbPool.query("delete from public.zvoove_discovery_sweeps");
    fetchStub = new ZvooveFetchStub();
    fetchStub.install();
  });

  afterEach(async () => {
    fetchStub.restore();
    if (trackedResourceIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where zvoove_resource_id = any($1::text[])", [
        trackedResourceIds,
      ]);
      trackedResourceIds.length = 0;
    }
    if (trackedApplicantIds.length > 0) {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [trackedApplicantIds]);
      trackedApplicantIds.length = 0;
    }
  });

  let idCounter = 0;
  function nextCandidateId(): number {
    idCounter += 1;
    return Date.now() * 1000 + idCounter;
  }

  function track(id: number): string {
    const resourceId = String(id);
    trackedResourceIds.push(resourceId);
    return resourceId;
  }

  function listItem(id: number, officeId = 100) {
    return { candidateId: id, name: "Synthetic Candidate", status: "Applicant", officeId, entryDate: "2026-10-06" };
  }

  function detail(id: number, overrides: { email?: string | null; officeId?: number } = {}) {
    return {
      id,
      officeId: overrides.officeId ?? 100,
      firstName: "Discovery",
      lastName: "Safetytest",
      email: overrides.email === undefined ? `discovery-safety-${id}-${randomUUID()}@example.invalid` : overrides.email,
      externalPayrollEmployeeNumber: null,
      address: { phone1: "0151-0000000" },
    };
  }

  async function setWatermark(secondsAgo: number | null): Promise<void> {
    await dbPool.query(
      `update public.zvoove_discovery_state
          set last_successful_sweep_started_at =
            case when $1::int is null then null else now() - make_interval(secs => $1::int) end
        where id = 1`,
      [secondsAgo],
    );
  }

  async function getState() {
    const { rows } = await dbPool.query("select * from public.zvoove_discovery_state where id = 1");
    return rows[0] as {
      last_successful_sweep_started_at: Date | null;
      last_failure_code: string | null;
      last_failure_at: Date | null;
      continuity_established_at: Date | null;
    };
  }

  async function getRow(resourceId: string) {
    const { rows } = await dbPool.query(
      "select *, to_char(zvoove_entry_date, 'YYYY-MM-DD') as zvoove_entry_date_text from public.zvoove_inbound_candidates where zvoove_resource_id = $1",
      [resourceId],
    );
    return rows[0] as
      | {
          id: string;
          status: string;
          applicant_id: string | null;
          staged_reason: string | null;
          discovery_continuity: string | null;
          discovery_source: string;
          zvoove_office_id: number | null;
          zvoove_entry_date_text: string | null;
          released_at: Date | null;
          released_by: string | null;
          dismissed_at: Date | null;
          dismissed_by: string | null;
          claim_token: string | null;
        }
      | undefined;
  }

  async function countRows(resourceId: string): Promise<number> {
    const { rows } = await dbPool.query("select count(*)::int as n from public.zvoove_inbound_candidates where zvoove_resource_id = $1", [
      resourceId,
    ]);
    return rows[0].n as number;
  }

  async function invitationFor(inboundId: string) {
    const { rows } = await dbPool.query(
      "select status, attempt_count from public.applicant_invitations where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    return rows as { status: string; attempt_count: number }[];
  }

  /**
   * The global reconcile, retried on the transient failures a parallel test
   * file can cause (deadlock 40P01; FK violation 23503 when another file
   * deletes an inbound row mid-insert). Only called where "reconcile cannot
   * bypass the gate" is itself the thing under test.
   */
  async function reconcile(): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const result = await client.rpc("zvoove_invitation_reconcile");
      if (!result.error) return;
      if (!["40P01", "23503"].includes(result.error.code ?? "") || attempt >= 4) {
        throw new Error(`zvoove_invitation_reconcile failed: ${result.error.code}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }

  /**
   * processInvitationForApplicant with a bounded retry on 'internal_error':
   * it runs the GLOBAL zvoove_invitation_reconcile first, which can deadlock
   * against another test file's concurrent reconcile. A genuine failure still
   * surfaces after the retries.
   */
  async function sendInvitationFor(applicantId: string) {
    let outcome = await processInvitationForApplicant(applicantId);
    for (let attempt = 0; attempt < 4 && outcome.outcome === "internal_error"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      outcome = await processInvitationForApplicant(applicantId);
    }
    return outcome;
  }

  function emailsSentTo(address: string): number {
    return pipelineResendSendMock.mock.calls.filter((call) => JSON.stringify(call[0]).includes(address)).length;
  }

  function detailCalls(resourceId: string): number {
    return fetchStub.calls.filter((c) => c.path.startsWith(`/temp-staffing-de/v3/candidates/${resourceId}`)).length;
  }

  /**
   * The full scheduler cycle (discovery, then the GLOBAL invitation pass).
   * Used by exactly one test: the invitation pass would otherwise claim and
   * send other test files' pending invitations running in parallel.
   */
  async function cycle() {
    const { runZvooveDiscoveryCycle } = await import("@/lib/zvoove/discovery-cycle");
    return runZvooveDiscoveryCycle();
  }

  /** One discovery sweep only — no global invitation pass. */
  async function sweep() {
    const { runZvooveCandidateListDiscoverySweep } = await import("@/lib/zvoove/inbound/discovery-sweep-service");
    return runZvooveCandidateListDiscoverySweep();
  }

  /** The completed discovery result of a cycle; fails the test if discovery did not complete. */
  function discoveryResult(summary: Awaited<ReturnType<typeof cycle>>) {
    if (summary.discovery.status !== "completed") {
      throw new Error("discovery stage threw");
    }
    return summary.discovery.result;
  }

  /** Records a bootstrap success so that the next sweep is judged healthy. */
  async function establishContinuity(): Promise<void> {
    fetchStub.setCandidateList([]);
    expect(await sweep()).toMatchObject({ outcome: "completed", continuityAdvanced: true });
  }

  /** Stages one candidate via a gap sweep and returns its resource id. */
  async function stageOne(): Promise<{ id: number; resourceId: string }> {
    const id = nextCandidateId();
    const resourceId = track(id);
    await setWatermark(3600);
    fetchStub.setCandidateList([listItem(id)]);
    await sweep();
    expect((await getRow(resourceId))?.status).toBe("awaiting_release");
    return { id, resourceId };
  }

  describe("continuity: fresh versus uncertain candidates", () => {
    test("BOOTSTRAP: with no successful sweep on record an unknown candidate is staged — no detail GET, no applicant, no invitation, no email", async () => {
      const id = nextCandidateId();
      const resourceId = track(id);
      fetchStub.setCandidateList([listItem(id)]);

      const result = (await sweep());

      expect(result).toMatchObject({ outcome: "completed", continuity: "bootstrap", continuityAdvanced: true });
      const row = await getRow(resourceId);
      expect(row).toMatchObject({
        status: "awaiting_release",
        staged_reason: "bootstrap",
        discovery_continuity: "bootstrap",
        discovery_source: "candidate_list",
        zvoove_office_id: 100,
        applicant_id: null,
      });
      expect(row?.zvoove_entry_date_text).toBe("2026-10-06");
      expect(detailCalls(resourceId)).toBe(0);
      expect(await invitationFor(row!.id)).toEqual([]);
      expect(pipelineResendSendMock).not.toHaveBeenCalled();
    });

    test("the successful bootstrap sweep establishes continuity: the NEXT sweep is healthy and a new candidate flows automatically", async () => {
      await establishContinuity();

      const id = nextCandidateId();
      const resourceId = track(id);
      const body = detail(id);
      fetchStub.setCandidateList([listItem(id)]);
      fetchStub.setCandidate(resourceId, { status: 200, body });

      const result = discoveryResult(await cycle());

      expect(result).toMatchObject({ outcome: "completed", continuity: "healthy", continuityAdvanced: true });
      const row = (await getRow(resourceId))!;
      expect(row).toMatchObject({ status: "imported", discovery_continuity: "healthy", discovery_source: "candidate_list" });
      trackedApplicantIds.push(row.applicant_id!);
      expect(row.staged_reason).toBeNull();
      expect(await invitationFor(row.id)).toEqual([{ status: "sent", attempt_count: 1 }]);
      expect(emailsSentTo(body.email as string)).toBe(1);
      const { rows: links } = await dbPool.query(
        "select personalnummer_source from public.zvoove_links where applicant_id = $1",
        [row.applicant_id],
      );
      expect(links[0].personalnummer_source).toBe("candidate_id");
    });

    test("GAP: a candidate first seen after a gap longer than the allowed gap is staged, never invited", async () => {
      await establishContinuity();
      await setWatermark(10 * 60); // the last successful sweep started 10 minutes ago

      const id = nextCandidateId();
      const resourceId = track(id);
      fetchStub.setCandidateList([listItem(id)]);

      const result = (await sweep());

      expect(result).toMatchObject({ outcome: "completed", continuity: "gap", continuityAdvanced: true });
      expect(await getRow(resourceId)).toMatchObject({
        status: "awaiting_release",
        staged_reason: "continuity_gap",
        discovery_continuity: "gap",
        applicant_id: null,
      });
      expect(detailCalls(resourceId)).toBe(0);
      expect(pipelineResendSendMock).not.toHaveBeenCalled();
    });

    test("a gap just inside the allowed window is still healthy (boundary)", async () => {
      await establishContinuity();
      await setWatermark(4 * 60); // 4 minutes < the 5-minute allowed gap

      const id = nextCandidateId();
      const resourceId = track(id);
      fetchStub.setCandidateList([listItem(id)]);
      fetchStub.setCandidate(resourceId, { status: 200, body: detail(id) });

      expect((await sweep())).toMatchObject({ continuity: "healthy" });
      const row = (await getRow(resourceId))!;
      trackedApplicantIds.push(row.applicant_id!);
      expect(row.status).toBe("imported");
    });

    test("recovery: after a gap sweep succeeds, the following sweep is healthy again", async () => {
      await establishContinuity();
      await setWatermark(3600);
      fetchStub.setCandidateList([]);
      expect((await sweep())).toMatchObject({ continuity: "gap", continuityAdvanced: true });

      fetchStub.setCandidateList([]);
      expect((await sweep())).toMatchObject({ continuity: "healthy" });
    });

    test("a failed list call never advances the watermark and records only a safe failure code", async () => {
      await establishContinuity();
      const before = (await getState()).last_successful_sweep_started_at!.getTime();

      fetchStub.setCandidateListStatus(503);
      const summary = await sweep();

      expect(summary).toMatchObject({ outcome: "list_failed" });
      const state = await getState();
      expect(state.last_successful_sweep_started_at!.getTime()).toBe(before);
      expect(state.last_failure_code).toMatch(/^[a-z0-9_]+$/);
      const { rows } = await dbPool.query(
        "select outcome, failure_code from public.zvoove_discovery_sweeps order by started_at desc limit 1",
      );
      expect(rows[0].outcome).toBe("failed");
      expect(rows[0].failure_code).toBe(state.last_failure_code);
    });

    test("an outage longer than the allowed gap is NOT hidden by the failed sweeps in between: the next success is a gap sweep", async () => {
      await establishContinuity();
      await setWatermark(10 * 60);
      fetchStub.setCandidateListStatus(503);
      await sweep();
      await sweep();

      const id = nextCandidateId();
      const resourceId = track(id);
      fetchStub.setCandidateList([listItem(id)]);
      const result = (await sweep());

      expect(result).toMatchObject({ continuity: "gap" });
      expect((await getRow(resourceId))?.status).toBe("awaiting_release");
    });

    test("restart safety: continuity lives in the database, not in process memory", async () => {
      await establishContinuity();
      vi.resetModules(); // a brand-new process, as after an app restart

      const id = nextCandidateId();
      const resourceId = track(id);
      const body = detail(id);
      fetchStub.setCandidateList([listItem(id)]);
      fetchStub.setCandidate(resourceId, { status: 200, body });

      // sweep() imports the service fresh after the module reset.
      const summary = await sweep();

      expect(summary).toMatchObject({ continuity: "healthy" });
      const row = (await getRow(resourceId))!;
      trackedApplicantIds.push(row.applicant_id!);
      expect(row.status).toBe("imported");
    });

    test("an already imported candidate that is listed again changes nothing and sends nothing", async () => {
      await establishContinuity();
      const id = nextCandidateId();
      const resourceId = track(id);
      const body = detail(id);
      fetchStub.setCandidateList([listItem(id)]);
      fetchStub.setCandidate(resourceId, { status: 200, body });
      await sweep();
      const first = (await getRow(resourceId))!;
      trackedApplicantIds.push(first.applicant_id!);
      expect(await sendInvitationFor(first.applicant_id!)).toMatchObject({ outcome: "sent" });
      expect(emailsSentTo(body.email as string)).toBe(1);

      await sweep();
      await sweep();

      expect(await countRows(resourceId)).toBe(1);
      expect((await getRow(resourceId))?.status).toBe("imported");
      expect(emailsSentTo(body.email as string)).toBe(1);
      expect(detailCalls(resourceId)).toBe(1);
    });

    test("a staged candidate that is listed again stays staged: not re-recorded, not processed", async () => {
      const { id, resourceId } = await stageOne();
      fetchStub.setCandidateList([listItem(id)]);

      await sweep();
      await sweep();

      expect(await countRows(resourceId)).toBe(1);
      expect((await getRow(resourceId))?.status).toBe("awaiting_release");
      expect(detailCalls(resourceId)).toBe(0);
    });

    test("pre-import rows that waited across a gap are staged; released and administrative rows and recently touched rows are not", async () => {
      await establishContinuity();
      const stale = track(nextCandidateId());
      const released = track(nextCandidateId());
      const admin = track(nextCandidateId());
      const fresh = track(nextCandidateId());
      const insert = `insert into public.zvoove_inbound_candidates
          (zvoove_resource_id, status, zvoove_office_id, updated_at, released_at, discovery_source, discovery_actor, discovery_reason)
        values ($1, 'processing_failed', 100, $2, $3, $4, $5, $6)`;
      const longAgo = new Date(Date.now() - 3600_000);
      await dbPool.query(insert, [stale, longAgo, null, "changelog", null, null]);
      await dbPool.query(insert, [released, longAgo, new Date(), "changelog", null, null]);
      await dbPool.query(insert, [admin, longAgo, null, "administrative", "ops", "manual"]);
      await dbPool.query(insert, [fresh, new Date(), null, "changelog", null, null]);
      // Keep the sweep's own DB-wide retry away from these rows' detail GETs.
      for (const r of [stale, released, admin, fresh]) fetchStub.setCandidate(r, { status: 503, body: {} });

      await setWatermark(3600);
      fetchStub.setCandidateList([]);
      await sweep();

      expect((await getRow(stale))?.status).toBe("awaiting_release");
      expect((await getRow(stale))?.staged_reason).toBe("continuity_gap");
      expect((await getRow(released))?.status).not.toBe("awaiting_release");
      expect((await getRow(admin))?.status).not.toBe("awaiting_release");
      expect((await getRow(fresh))?.status).not.toBe("awaiting_release");
    });

    test("healthy sweeps never demote waiting rows", async () => {
      await establishContinuity();
      const waiting = track(nextCandidateId());
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, updated_at)
         values ($1, 'processing_failed', 100, now() - interval '1 hour')`,
        [waiting],
      );
      fetchStub.setCandidate(waiting, { status: 503, body: {} });
      fetchStub.setCandidateList([]);

      expect((await sweep())).toMatchObject({ continuity: "healthy" });

      expect((await getRow(waiting))?.status).not.toBe("awaiting_release");
    });

    test("BACKLOG: more unknown candidates than one sweep records drain over consecutive sweeps — no livelock, observable failure code, never auto-invited", async () => {
      const ids = Array.from({ length: 502 }, () => nextCandidateId()); // the per-sweep record cap is 500
      const resources = ids.map(track);
      fetchStub.setCandidateList(ids.map((id) => listItem(id))); // the real endpoint returns the FULL array every time
      const countRecorded = async () =>
        (
          await dbPool.query("select count(*)::int as n from public.zvoove_inbound_candidates where zvoove_resource_id = any($1::text[])", [
            resources,
          ])
        ).rows[0].n as number;

      const first = await sweep();
      expect(first).toMatchObject({ outcome: "completed", continuityAdvanced: false });
      expect(await countRecorded()).toBe(500);
      expect((await getState()).last_successful_sweep_started_at).toBeNull(); // watermark did not move
      expect((await getState()).last_failure_code).toBe("too_many_candidates"); // observable, safe code

      const second = await sweep();
      expect(second).toMatchObject({ outcome: "completed", continuityAdvanced: true, stagedCount: 2 });
      expect(await countRecorded()).toBe(502);
      expect((await getState()).last_successful_sweep_started_at).not.toBeNull();

      const third = await sweep();
      expect(third).toMatchObject({ outcome: "completed", continuityAdvanced: true, stagedCount: 0 });
      const { rows } = await dbPool.query(
        "select status, count(*)::int as n from public.zvoove_inbound_candidates where zvoove_resource_id = any($1::text[]) group by 1",
        [resources],
      );
      expect(rows).toEqual([{ status: "awaiting_release", n: 502 }]); // every one staged exactly once, none converted
      expect(pipelineResendSendMock).not.toHaveBeenCalled();
    }, 120_000);

    test("a partial sweep (one candidate could not be recorded) must not advance the watermark, and the candidates that were recorded are still handled", async () => {
      await establishContinuity();
      await setWatermark(60);
      const before = (await getState()).last_successful_sweep_started_at!.getTime();

      const okId = nextCandidateId();
      const badId = nextCandidateId();
      const okResource = track(okId);
      const badResource = track(badId);
      fetchStub.setCandidate(okResource, { status: 200, body: detail(okId) });
      fetchStub.setCandidateList([listItem(okId), listItem(badId)]);

      // Simulate a database error while recording exactly one candidate by
      // wrapping the admin client's rpc(); every other call goes to the real
      // database. (Temporary DDL such as a failing trigger is deliberately not
      // used: it needs an ACCESS EXCLUSIVE lock on a table every parallel test
      // file uses.)
      vi.resetModules();
      vi.doMock("@/lib/supabase/admin", async () => {
        const actual = await vi.importActual<typeof import("@/lib/supabase/admin")>("@/lib/supabase/admin");
        return {
          ...actual,
          createAdminClient: () => {
            const real = actual.createAdminClient();
            return new Proxy(real, {
              get(target, prop, receiver) {
                if (prop === "rpc") {
                  return (name: string, args: Record<string, unknown>) =>
                    name === "zvoove_discovery_record_candidate" && args.p_zvoove_resource_id === badResource
                      ? Promise.resolve({ data: null, error: { code: "40001", message: "simulated record failure" } })
                      : target.rpc(name, args);
                }
                return Reflect.get(target, prop, receiver);
              },
            });
          },
        };
      });
      try {
        const result = await sweep();

        expect(result).toMatchObject({ outcome: "completed", continuityAdvanced: false });
        expect((await getState()).last_successful_sweep_started_at!.getTime()).toBe(before);
        expect((await getState()).last_failure_code).toBe("candidate_record_failed");
        expect(await getRow(badResource)).toBeUndefined();
        const ok = (await getRow(okResource))!;
        trackedApplicantIds.push(ok.applicant_id!);
        expect(ok.status).toBe("imported");
      } finally {
        vi.doUnmock("@/lib/supabase/admin");
        vi.resetModules();
      }
    });
  });

  describe("the staging gate: awaiting_release and dismissed can never flow automatically", () => {
    test("a staged row cannot be claimed, so it can never be imported", async () => {
      const { resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;

      const claimed = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: row.id })) as unknown[];

      expect(claimed).toHaveLength(0);
    });

    test("reconciliation never creates an invitation for a staged or dismissed row", async () => {
      const staged = await stageOne();
      const dismissedId = nextCandidateId();
      const dismissedResource = track(dismissedId);
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, staged_reason, staged_at, dismissed_at)
         values ($1, 'dismissed', 100, 'bootstrap', now(), now())`,
        [dismissedResource],
      );

      await reconcile();

      expect(await invitationFor((await getRow(staged.resourceId))!.id)).toEqual([]);
      expect(await invitationFor((await getRow(dismissedResource))!.id)).toEqual([]);
    });

    test("the legacy discover RPCs (used by an old build or a revived changelog path) now stage instead of auto-flowing", async () => {
      const unleased = track(nextCandidateId());
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: unleased }),
      ) as { status: string }[];
      expect(rows[0].status).toBe("awaiting_release");
      expect(await getRow(unleased)).toMatchObject({ status: "awaiting_release", staged_reason: "legacy_path" });
    });

    test("an unreleased candidate is never imported by the sweep even when its detail would import cleanly", async () => {
      const { id, resourceId } = await stageOne();
      fetchStub.setCandidate(resourceId, { status: 200, body: detail(id) });
      fetchStub.setCandidateList([listItem(id)]);

      await sweep();

      const row = (await getRow(resourceId))!;
      expect(row.status).toBe("awaiting_release");
      expect(row.applicant_id).toBeNull();
      expect(detailCalls(resourceId)).toBe(0);
    });
  });

  describe("Office release and dismiss", () => {
    async function release(inboundId: string, userId = mannheimOfficeUserId, branch = "Mannheim") {
      return client.rpc("office_release_zvoove_inbound_candidate", {
        p_inbound_candidate_id: inboundId,
        p_office_user_id: userId,
        p_office_branch: branch,
      });
    }
    async function dismiss(inboundId: string, userId = mannheimOfficeUserId, branch = "Mannheim") {
      return client.rpc("office_dismiss_zvoove_inbound_candidate", {
        p_inbound_candidate_id: inboundId,
        p_office_user_id: userId,
        p_office_branch: branch,
      });
    }

    test("RELEASE: only now do the normal import rules run, the invitation goes out exactly once, and the release is audited", async () => {
      const { id, resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;
      const body = detail(id);
      fetchStub.setCandidate(resourceId, { status: 200, body });

      const { releaseInboundCandidate } = await import("@/lib/office/invitations-service");
      const { processZvooveInboundCandidate } = await import("@/lib/zvoove/inbound/processing-service");

      expect(await releaseInboundCandidate(row.id, mannheimOfficeUserId, "Mannheim")).toBe("released");
      const afterRelease = (await getRow(resourceId))!;
      expect(afterRelease).toMatchObject({ status: "discovered", released_by: mannheimOfficeUserId });
      expect(afterRelease.released_at).not.toBeNull();
      expect(emailsSentTo(body.email as string)).toBe(0);

      const processed = await processZvooveInboundCandidate(row.id, "candidate_id");
      expect(processed.outcome).toBe("imported");
      const imported = (await getRow(resourceId))!;
      trackedApplicantIds.push(imported.applicant_id!);

      expect(await sendInvitationFor(imported.applicant_id!)).toMatchObject({ outcome: "sent" });
      expect(emailsSentTo(body.email as string)).toBe(1);
      expect(await invitationFor(row.id)).toEqual([{ status: "sent", attempt_count: 1 }]);

      // Repeating everything sends nothing more.
      expect(await releaseInboundCandidate(row.id, mannheimOfficeUserId, "Mannheim")).toBe("already_released");
      expect(await sendInvitationFor(imported.applicant_id!)).toMatchObject({ outcome: "already_sent" });
      fetchStub.setCandidateList([listItem(id)]);
      await sweep();
      expect(emailsSentTo(body.email as string)).toBe(1);
      expect(await countRows(resourceId)).toBe(1);
    });

    test("RELEASE keeps the identity-conflict protection: a candidate whose email already belongs to an applicant is blocked, nothing is merged or sent", async () => {
      await establishContinuity();
      const existingId = nextCandidateId();
      const existingResource = track(existingId);
      const existing = detail(existingId);
      fetchStub.setCandidateList([listItem(existingId)]);
      fetchStub.setCandidate(existingResource, { status: 200, body: existing });
      await sweep();
      trackedApplicantIds.push((await getRow(existingResource))!.applicant_id!);
      const sentBefore = emailsSentTo(existing.email as string);

      const { id, resourceId } = await stageOne();
      fetchStub.setCandidate(resourceId, { status: 200, body: detail(id, { email: existing.email as string }) });
      const { releaseInboundCandidate } = await import("@/lib/office/invitations-service");
      const { processZvooveInboundCandidate } = await import("@/lib/zvoove/inbound/processing-service");

      await releaseInboundCandidate((await getRow(resourceId))!.id, mannheimOfficeUserId, "Mannheim");
      const processed = await processZvooveInboundCandidate((await getRow(resourceId))!.id, "candidate_id");

      expect(processed.outcome).toBe("identity_conflict");
      const row = (await getRow(resourceId))!;
      expect(row).toMatchObject({ status: "identity_conflict", applicant_id: null });
      expect(await invitationFor(row.id)).toEqual([]);
      expect(emailsSentTo(existing.email as string)).toBe(sentBefore);
    });

    test("RELEASE keeps the office-mapping rule: a candidate whose Zvoove office is not mapped is blocked as office_unmapped", async () => {
      const { id, resourceId } = await stageOne();
      fetchStub.setCandidate(resourceId, { status: 200, body: detail(id, { officeId: 999 }) });
      const { releaseInboundCandidate } = await import("@/lib/office/invitations-service");
      const { processZvooveInboundCandidate } = await import("@/lib/zvoove/inbound/processing-service");

      await releaseInboundCandidate((await getRow(resourceId))!.id, mannheimOfficeUserId, "Mannheim");
      const processed = await processZvooveInboundCandidate((await getRow(resourceId))!.id, "candidate_id");

      expect(processed.outcome).toBe("office_unmapped");
      expect((await getRow(resourceId))?.applicant_id).toBeNull();
    });

    test("a released row that failed to import is retried by the sweep even when the list no longer reaches it", async () => {
      const { id, resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;
      const { releaseInboundCandidate } = await import("@/lib/office/invitations-service");
      await releaseInboundCandidate(row.id, mannheimOfficeUserId, "Mannheim");

      const body = detail(id);
      fetchStub.setCandidate(resourceId, { status: 200, body });
      await establishContinuity();
      fetchStub.setCandidateList([]); // not listed any more
      await sweep();

      const after = (await getRow(resourceId))!;
      trackedApplicantIds.push(after.applicant_id!);
      expect(after.status).toBe("imported");
      expect(await sendInvitationFor(after.applicant_id!)).toMatchObject({ outcome: "sent" });
      expect(emailsSentTo(body.email as string)).toBe(1);
    });

    test("an operator-injected (administrative) candidate is processed by the sweep even when the list does not reach it, and a gap never stages it", async () => {
      const id = nextCandidateId();
      const resourceId = track(id);
      expectRpcSuccess(
        await client.rpc("zvoove_inbound_admin_discover_candidate", {
          p_zvoove_resource_id: resourceId,
          p_actor: "ops-test",
          p_reason: "manual import of a specific candidate",
        }),
      );
      fetchStub.setCandidate(resourceId, { status: 200, body: detail(id) });
      fetchStub.setCandidateList([]);

      // No continuity on record (bootstrap): the explicit human act is still honored.
      await sweep();

      const row = (await getRow(resourceId))!;
      trackedApplicantIds.push(row.applicant_id!);
      expect(row).toMatchObject({ status: "imported", discovery_source: "administrative" });
    });

    test("an operator-injected candidate is not demoted by a continuity gap, passes the same identity and office checks, and cannot produce a duplicate invitation", async () => {
      await establishContinuity();
      await setWatermark(3600); // a genuine gap
      const id = nextCandidateId();
      const resourceId = track(id);
      const body = detail(id);
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates
           (zvoove_resource_id, status, zvoove_office_id, discovery_source, discovery_actor, discovery_reason, updated_at)
         values ($1, 'discovered', 100, 'administrative', 'ops-test', 'manual import', now() - interval '1 hour')`,
        [resourceId],
      );
      fetchStub.setCandidate(resourceId, { status: 200, body });
      fetchStub.setCandidateList([]);

      expect(await sweep()).toMatchObject({ continuity: "gap" });

      const row = (await getRow(resourceId))!;
      trackedApplicantIds.push(row.applicant_id!);
      expect(row.status).toBe("imported"); // never awaiting_release
      await Promise.all([sendInvitationFor(row.applicant_id!), sendInvitationFor(row.applicant_id!)]);
      await sweep();
      await sendInvitationFor(row.applicant_id!);
      expect(await invitationFor(row.id)).toHaveLength(1);
      expect(emailsSentTo(body.email as string)).toBe(1);

      // The same safety rules still apply to an operator-injected candidate:
      const conflictId = nextCandidateId();
      const conflictResource = track(conflictId);
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, discovery_source, discovery_actor, discovery_reason)
         values ($1, 'discovered', 100, 'administrative', 'ops-test', 'manual import')`,
        [conflictResource],
      );
      fetchStub.setCandidate(conflictResource, { status: 200, body: detail(conflictId, { email: body.email as string }) });
      const unmappedId = nextCandidateId();
      const unmappedResource = track(unmappedId);
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, discovery_source, discovery_actor, discovery_reason)
         values ($1, 'discovered', 100, 'administrative', 'ops-test', 'manual import')`,
        [unmappedResource],
      );
      fetchStub.setCandidate(unmappedResource, { status: 200, body: detail(unmappedId, { officeId: 999 }) });

      await sweep();

      expect(await getRow(conflictResource)).toMatchObject({ status: "identity_conflict", applicant_id: null });
      expect(await getRow(unmappedResource)).toMatchObject({ status: "office_unmapped", applicant_id: null });
      expect(emailsSentTo(body.email as string)).toBe(1);
    });

    test("DISMISS is terminal: no applicant, no invitation, never re-discovered, and the row is kept", async () => {
      const { id, resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;

      const { dismissInboundCandidate, releaseInboundCandidate } = await import("@/lib/office/invitations-service");
      expect(await dismissInboundCandidate(row.id, mannheimOfficeUserId, "Mannheim")).toBe("dismissed");
      expect(await dismissInboundCandidate(row.id, mannheimOfficeUserId, "Mannheim")).toBe("already_dismissed");

      const dismissed = (await getRow(resourceId))!;
      expect(dismissed).toMatchObject({ status: "dismissed", dismissed_by: mannheimOfficeUserId, applicant_id: null });
      expect(dismissed.dismissed_at).not.toBeNull();

      // Later sweeps list it again and even have healthy continuity.
      await establishContinuity();
      fetchStub.setCandidate(resourceId, { status: 200, body: detail(id) });
      fetchStub.setCandidateList([listItem(id)]);
      await sweep();
      await sweep();
      await reconcile();

      expect(await countRows(resourceId)).toBe(1);
      expect((await getRow(resourceId))?.status).toBe("dismissed");
      expect(detailCalls(resourceId)).toBe(0);
      expect(await invitationFor(row.id)).toEqual([]);
      expect(pipelineResendSendMock).not.toHaveBeenCalled();
      // A dismissal cannot be undone by releasing.
      expect(await releaseInboundCandidate(row.id, mannheimOfficeUserId, "Mannheim")).toBe("dismissed");
    });

    test("only an awaiting_release row can be released or dismissed", async () => {
      const resourceId = track(nextCandidateId());
      await dbPool.query(
        "insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id) values ($1, 'email_missing', 100)",
        [resourceId],
      );
      const row = (await getRow(resourceId))!;

      expect(expectRpcSuccess(await release(row.id))).toEqual([{ outcome: "not_releasable" }]);
      expect(expectRpcSuccess(await dismiss(row.id))).toEqual([{ outcome: "not_dismissible" }]);
      expect((await getRow(resourceId))?.status).toBe("email_missing");
    });

    test("AUTHORIZATION: another branch's Office user, an unknown user or an unmapped-office row cannot release or dismiss", async () => {
      const { resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;

      expectRpcError(await release(row.id, hannoverOfficeUserId, "Hannover"), "P0002");
      expectRpcError(await dismiss(row.id, hannoverOfficeUserId, "Hannover"), "P0002");
      expectRpcError(await release(row.id, randomUUID(), "Mannheim"), "P0002");
      // A user claiming a branch they do not belong to.
      expectRpcError(await release(row.id, hannoverOfficeUserId, "Mannheim"), "P0002");
      expectRpcError(await release(randomUUID()), "P0002");

      const unmapped = track(nextCandidateId());
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, staged_reason, staged_at)
         values ($1, 'awaiting_release', 999, 'bootstrap', now())`,
        [unmapped],
      );
      expectRpcError(await release((await getRow(unmapped))!.id), "P0002");

      expect((await getRow(resourceId))?.status).toBe("awaiting_release");
    });

    test("AUTHORIZATION: neither anon nor authenticated roles may call any of the new RPCs", async () => {
      const anon = anonClient;
      const id = randomUUID();
      const calls = [
        anon.rpc("zvoove_discovery_begin_sweep"),
        anon.rpc("zvoove_discovery_record_candidate", { p_sweep_id: id, p_zvoove_resource_id: "1" }),
        anon.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: id, p_succeeded: true }),
        anon.rpc("office_release_zvoove_inbound_candidate", {
          p_inbound_candidate_id: id,
          p_office_user_id: id,
          p_office_branch: "Mannheim",
        }),
        anon.rpc("office_dismiss_zvoove_inbound_candidate", {
          p_inbound_candidate_id: id,
          p_office_user_id: id,
          p_office_branch: "Mannheim",
        }),
        anon.rpc("office_suppress_applicant_onboarding", {
          p_applicant_id: id,
          p_office_user_id: id,
          p_office_branch: "Mannheim",
        }),
      ];
      for (const result of await Promise.all(calls)) {
        expect(result.error?.code).toBe("42501");
      }
    });

    test("CONCURRENCY: two simultaneous releases yield exactly one 'released' and one 'already_released'", async () => {
      const { resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;

      const [a, b] = await Promise.all([release(row.id), release(row.id)]);

      const outcomes = [expectRpcSuccess(a) as { outcome: string }[], expectRpcSuccess(b) as { outcome: string }[]]
        .map((r) => r[0].outcome)
        .sort();
      expect(outcomes).toEqual(["already_released", "released"]);
      expect((await getRow(resourceId))?.status).toBe("discovered");
    });

    test("CONCURRENCY: a simultaneous release and dismiss end in one consistent state", async () => {
      const { resourceId } = await stageOne();
      const row = (await getRow(resourceId))!;

      const [r, d] = await Promise.all([release(row.id), dismiss(row.id)]);
      const releaseOutcome = (expectRpcSuccess(r) as { outcome: string }[])[0].outcome;
      const dismissOutcome = (expectRpcSuccess(d) as { outcome: string }[])[0].outcome;
      const finalRow = (await getRow(resourceId))!;

      if (finalRow.status === "dismissed") {
        expect({ releaseOutcome, dismissOutcome }).toEqual({ releaseOutcome: "dismissed", dismissOutcome: "dismissed" });
        expect(finalRow.released_at).toBeNull();
      } else {
        expect(finalRow.status).toBe("discovered");
        expect({ releaseOutcome, dismissOutcome }).toEqual({ releaseOutcome: "released", dismissOutcome: "not_dismissible" });
        expect(finalRow.dismissed_at).toBeNull();
      }
    });
  });

  describe("concurrency and duplicate discovery", () => {
    test("two concurrent GAP sweeps listing the same candidates record each exactly once and stage it", async () => {
      await establishContinuity();
      await setWatermark(3600);
      const ids = [nextCandidateId(), nextCandidateId(), nextCandidateId()];
      const resources = ids.map(track);
      fetchStub.setCandidateList(ids.map((id) => listItem(id)));

      await Promise.all([sweep(), sweep()]);

      for (const resourceId of resources) {
        expect(await countRows(resourceId)).toBe(1);
        expect((await getRow(resourceId))?.status).toBe("awaiting_release");
      }
      expect(pipelineResendSendMock).not.toHaveBeenCalled();
    });

    test("two concurrent HEALTHY sweeps for the same new candidate create one applicant; concurrent invitation sends yield one invitation and one email", async () => {
      await establishContinuity();
      const id = nextCandidateId();
      const resourceId = track(id);
      const body = detail(id);
      fetchStub.setCandidateList([listItem(id)]);
      fetchStub.setCandidate(resourceId, { status: 200, body });

      await Promise.all([sweep(), sweep()]);

      expect(await countRows(resourceId)).toBe(1);
      const row = (await getRow(resourceId))!;
      trackedApplicantIds.push(row.applicant_id!);
      expect(row.status).toBe("imported");
      await Promise.all([sendInvitationFor(row.applicant_id!), sendInvitationFor(row.applicant_id!)]);
      expect(await invitationFor(row.id)).toHaveLength(1);
      expect(emailsSentTo(body.email as string)).toBe(1);
    });

    test("concurrent begin_sweep calls on a fresh state both see 'bootstrap'; out-of-order completion never moves the watermark backwards", async () => {
      const [a, b] = await Promise.all([client.rpc("zvoove_discovery_begin_sweep"), client.rpc("zvoove_discovery_begin_sweep")]);
      const sweepA = (expectRpcSuccess(a) as { sweep_id: string; sweep_continuity: string; sweep_started_at: string }[])[0];
      const sweepB = (expectRpcSuccess(b) as { sweep_id: string; sweep_continuity: string; sweep_started_at: string }[])[0];
      expect([sweepA.sweep_continuity, sweepB.sweep_continuity]).toEqual(["bootstrap", "bootstrap"]);

      const later = new Date(sweepA.sweep_started_at) > new Date(sweepB.sweep_started_at) ? sweepA : sweepB;
      const earlier = later === sweepA ? sweepB : sweepA;
      expectRpcSuccess(await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: later.sweep_id, p_succeeded: true }));
      const afterLater = (await getState()).last_successful_sweep_started_at!.getTime();
      expectRpcSuccess(await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: earlier.sweep_id, p_succeeded: true }));

      expect((await getState()).last_successful_sweep_started_at!.getTime()).toBe(afterLater);
    });

    test("complete_sweep is idempotent and record_candidate refuses a sweep that is not running", async () => {
      const begun = (expectRpcSuccess(await client.rpc("zvoove_discovery_begin_sweep")) as { sweep_id: string }[])[0];
      const first = expectRpcSuccess(
        await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: begun.sweep_id, p_succeeded: false, p_failure_code: "timeout" }),
      ) as { recorded: boolean }[];
      const second = expectRpcSuccess(
        await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: begun.sweep_id, p_succeeded: true }),
      ) as { recorded: boolean }[];

      expect(first[0].recorded).toBe(true);
      expect(second[0].recorded).toBe(false);
      expect((await getState()).last_successful_sweep_started_at).toBeNull(); // the first (failed) completion stands
      expectRpcError(
        await client.rpc("zvoove_discovery_record_candidate", { p_sweep_id: begun.sweep_id, p_zvoove_resource_id: "1" }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("zvoove_discovery_record_candidate", { p_sweep_id: randomUUID(), p_zvoove_resource_id: "1" }),
        "P0002",
      );
    });

    test("complete_sweep validates its input: a failure needs a safe code, a success must not carry one", async () => {
      const begun = (expectRpcSuccess(await client.rpc("zvoove_discovery_begin_sweep")) as { sweep_id: string }[])[0];
      expectRpcError(await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: begun.sweep_id, p_succeeded: false }), "P0004");
      expectRpcError(
        await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: begun.sweep_id, p_succeeded: false, p_failure_code: "Bad Code!" }),
        "P0004",
      );
      expectRpcError(
        await client.rpc("zvoove_discovery_complete_sweep", { p_sweep_id: begun.sweep_id, p_succeeded: true, p_failure_code: "x" }),
        "P0004",
      );
      expectRpcError(await client.rpc("zvoove_discovery_record_candidate", { p_sweep_id: begun.sweep_id, p_zvoove_resource_id: "  " }), "P0004");
    });
  });

  describe("Office list", () => {
    test("staged and dismissed candidates appear under their own categories, scoped to the right branch", async () => {
      const staged = await stageOne();
      const dismissedResource = track(nextCandidateId());
      await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, staged_reason, staged_at, dismissed_at)
         values ($1, 'dismissed', 100, 'bootstrap', now(), now())`,
        [dismissedResource],
      );

      const list = async (category: string, branch: string) => {
        const data = expectRpcSuccess(
          await client.rpc("office_list_zvoove_invitations", { p_category: category, p_page: 1, p_page_size: 100, p_office_branch: branch }),
        ) as { items: { zvoove_resource_id: string; category: string; staged_reason: string | null; zvoove_entry_date: string | null }[] }[];
        return data[0].items;
      };

      const awaiting = await list("awaiting_release", "Mannheim");
      const mine = awaiting.find((i) => i.zvoove_resource_id === staged.resourceId);
      expect(mine).toMatchObject({ category: "awaiting_release", staged_reason: "continuity_gap", zvoove_entry_date: "2026-10-06" });
      expect((await list("dismissed", "Mannheim")).some((i) => i.zvoove_resource_id === dismissedResource)).toBe(true);
      expect((await list("awaiting_release", "Hannover")).some((i) => i.zvoove_resource_id === staged.resourceId)).toBe(false);
      expect((await list("pending", "Mannheim")).some((i) => i.zvoove_resource_id === staged.resourceId)).toBe(false);
    });
  });
});
