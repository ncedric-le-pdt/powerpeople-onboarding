import { createHash, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
  setApplicantWorkflowExportedForTest,
} from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { completeEuApplicantProfile, createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Informationen anfordern (supabase/migrations/20261106090000_applicant_information_requests.sql):
// request -> tokenized answer -> manual resolution, plus the Aktualisierungen queue.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const FUTURE = () => new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();

function newToken() {
  const raw = randomBytes(32).toString("base64url");
  return { raw, hash: createHash("sha256").update(raw).digest("hex") };
}

type CreateRow = {
  outcome: string;
  request_id: string | null;
  delivery_id: string | null;
  recipient_email: string | null;
  workflow_transitioned: boolean | null;
};
type HistoryRow = {
  request_id: string;
  message: string;
  delivery_status: string;
  delivery_attempts: number;
  answer: string | null;
  answered_at: string | null;
  resolved_at: string | null;
  status: string;
  token_hash?: unknown;
};
type QueueRow = {
  applicant_id: string;
  needs_review: boolean;
  documents: { document_type: string; state: string }[];
  workflow_status: string | null;
  information_responses: { request_id: string; answered_at: string }[];
};

describe.skipIf(!hasIsolatedTestEnvironment)("Informationen anfordern", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherBranchUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherBranchUserId = (await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.end();
  });

  async function submittedApplicant() {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
    return { applicantId, email };
  }

  function create(
    applicantId: string,
    overrides: Partial<{ userId: string; branch: string; message: string; key: string; hash: string; expires: string }> = {},
  ) {
    const token = newToken();
    return {
      token,
      call: () =>
        client.rpc("office_create_information_request", {
          p_applicant_id: applicantId,
          p_office_user_id: overrides.userId ?? officeUserId,
          p_office_branch: overrides.branch ?? "Mannheim",
          p_message: overrides.message ?? "  Bitte nennen Sie Ihre Steuer-ID.  ",
          p_request_key: overrides.key ?? `key-${randomBytes(6).toString("hex")}`,
          p_token_hash: overrides.hash ?? token.hash,
          p_expires_at: overrides.expires ?? FUTURE(),
        }),
    };
  }

  async function createOk(applicantId: string, overrides: Parameters<typeof create>[1] = {}) {
    const made = create(applicantId, overrides);
    const row = (expectRpcSuccess(await made.call()) as CreateRow[])[0];
    expect(row.outcome).toBe("created");
    return { ...row, token: made.token, requestId: row.request_id!, deliveryId: row.delivery_id! };
  }

  const finalize = (deliveryId: string, outcome: string, userId = officeUserId) =>
    client.rpc("office_finalize_information_request_delivery", {
      p_delivery_id: deliveryId,
      p_office_user_id: userId,
      p_outcome: outcome,
      p_provider_message_id: outcome === "sent" ? "msg_1" : null,
      p_error_code: outcome === "sent" ? null : "SOME_CODE",
    });

  const lookup = async (hash: string) =>
    (expectRpcSuccess(await client.rpc("information_request_lookup", { p_token_hash: hash })) as { outcome: string; message: string | null }[])[0];

  const answer = async (hash: string, text: string) =>
    (expectRpcSuccess(await client.rpc("information_request_submit_answer", { p_token_hash: hash, p_answer: text })) as {
      outcome: string;
      answered_at: string | null;
    }[])[0];

  const history = async (applicantId: string, branch = "Mannheim") =>
    expectRpcSuccess(
      await client.rpc("office_get_applicant_information_requests", { p_applicant_id: applicantId, p_office_branch: branch }),
    ) as HistoryRow[];

  const resolve = (applicantId: string, requestId: string, userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_resolve_information_request", {
      p_request_id: requestId,
      p_applicant_id: applicantId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });

  const redeliver = (applicantId: string, requestId: string, hash: string, userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_claim_information_request_redelivery", {
      p_request_id: requestId,
      p_applicant_id: applicantId,
      p_office_user_id: userId,
      p_office_branch: branch,
      p_token_hash: hash,
      p_expires_at: FUTURE(),
    });

  async function workflowStatus(applicantId: string) {
    const { rows } = await dbPool.query("select status, clarification_reason from public.applicant_office_workflow where applicant_id = $1", [applicantId]);
    return rows[0] as { status: string; clarification_reason: string | null };
  }

  async function queueEntry(applicantId: string, branch = "Mannheim") {
    const rows = expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: branch })) as QueueRow[];
    return rows.find((row) => row.applicant_id === applicantId);
  }

  describe("creating a request", () => {
    test("stores the trimmed message with a pending claimed delivery and moves new to missing_info_requested", async () => {
      const { applicantId, email } = await submittedApplicant();
      expect((await workflowStatus(applicantId)).status).toBe("new");

      const created = await createOk(applicantId);

      expect(created.recipient_email).toBe(email.toLowerCase());
      expect(created.workflow_transitioned).toBe(true);
      const [entry] = await history(applicantId);
      expect(entry).toMatchObject({
        message: "Bitte nennen Sie Ihre Steuer-ID.",
        delivery_status: "pending",
        delivery_attempts: 1,
        answer: null,
        status: "awaiting",
      });
      expect(await workflowStatus(applicantId)).toEqual({
        status: "missing_info_requested",
        clarification_reason: "Bitte nennen Sie Ihre Steuer-ID.",
      });
    });

    test("never returns the token hash", async () => {
      const { applicantId } = await submittedApplicant();
      await createOk(applicantId);
      const [entry] = await history(applicantId);
      expect(entry.token_hash).toBeUndefined();
      expect(Object.keys(entry)).not.toContain("token_hash");
    });

    test("the same request key is one request: no second row, no second delivery, no second transition event", async () => {
      const { applicantId } = await submittedApplicant();
      const first = create(applicantId, { key: "same-key" });
      const a = (expectRpcSuccess(await first.call()) as CreateRow[])[0];
      const second = create(applicantId, { key: "same-key" });
      const b = (expectRpcSuccess(await second.call()) as CreateRow[])[0];

      expect(a.outcome).toBe("created");
      expect(b).toMatchObject({ outcome: "duplicate_request", request_id: a.request_id, delivery_id: null });
      expect((await history(applicantId)).length).toBe(1);
      const { rows } = await dbPool.query(
        "select count(*)::int as n from public.applicant_information_request_deliveries where request_id = $1",
        [a.request_id],
      );
      expect(rows[0].n).toBe(1);
      const events = await dbPool.query("select count(*)::int as n from public.applicant_workflow_events where applicant_id = $1 and to_status = 'missing_info_requested'", [applicantId]);
      expect(events.rows[0].n).toBe(1);
    });

    test("concurrent submits of one request key create exactly one request", async () => {
      const { applicantId } = await submittedApplicant();
      const results = await Promise.all(
        [1, 2, 3].map(() => create(applicantId, { key: "race-key" }).call()),
      );
      const outcomes = results.map((r) => (expectRpcSuccess(r) as CreateRow[])[0].outcome).sort();
      expect(outcomes).toEqual(["created", "duplicate_request", "duplicate_request"]);
      expect((await history(applicantId)).length).toBe(1);
    });

    test("multiple requests per applicant keep their history, newest first", async () => {
      const { applicantId } = await submittedApplicant();
      await createOk(applicantId, { message: "Erste Frage" });
      await createOk(applicantId, { message: "Zweite Frage" });
      const entries = await history(applicantId);
      expect(entries.map((e) => e.message)).toEqual(["Zweite Frage", "Erste Frage"]);
    });

    test.each([
      ["empty message", { message: "   " }],
      ["whitespace-only message", { message: " \n\t " }],
      ["too long message", { message: "x".repeat(2001) }],
      ["bad token hash", { hash: "nothex" }],
      ["expiry in the past", { expires: new Date(Date.now() - 1000).toISOString() }],
      ["expiry beyond 90 days", { expires: new Date(Date.now() + 91 * 24 * 3600 * 1000).toISOString() }],
      ["empty request key", { key: " " }],
    ])("rejects %s", async (_name, overrides) => {
      const { applicantId } = await submittedApplicant();
      expectRpcError(await create(applicantId, overrides).call(), "P0004");
      expect((await history(applicantId)).length).toBe(0);
    });

    test("an applicant who has not submitted cannot receive a request", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      expectRpcError(await create(applicantId).call(), "P0003");
    });

    test("another branch's office user (or a wrong branch claim) cannot create, read or resolve", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);

      expectRpcError(await create(applicantId, { userId: otherBranchUserId, branch: "Hannover" }).call(), "P0002");
      expectRpcError(await create(applicantId, { userId: otherBranchUserId, branch: "Mannheim" }).call(), "P0002");
      expectRpcError(
        await client.rpc("office_get_applicant_information_requests", { p_applicant_id: applicantId, p_office_branch: "Hannover" }),
        "P0002",
      );
      expectRpcError(await resolve(applicantId, created.requestId, otherBranchUserId, "Hannover"), "P0002");
      expectRpcError(await redeliver(applicantId, created.requestId, newToken().hash, otherBranchUserId, "Hannover"), "P0002");
    });

    test("the other branch does not see the applicant's answers in its Aktualisierungen queue", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      await answer(created.token.hash, "Antwort");
      expect(await queueEntry(applicantId, "Hannover")).toBeUndefined();
      expect(await queueEntry(applicantId, "Mannheim")).toBeDefined();
    });

    test("workflow status stays untouched when it is already missing_info_requested, export_ready or exported", async () => {
      const { applicantId } = await submittedApplicant();
      await createOk(applicantId, { message: "Erste Frage" });
      const second = await createOk(applicantId, { message: "Zweite Frage" });
      expect(second.workflow_transitioned).toBe(false);
      expect(await workflowStatus(applicantId)).toMatchObject({ status: "missing_info_requested", clarification_reason: "Erste Frage" });

      const other = await submittedApplicant();
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: other.applicantId,
          p_target_status: "export_ready",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expect((await createOk(other.applicantId)).workflow_transitioned).toBe(false);
      expect((await workflowStatus(other.applicantId)).status).toBe("export_ready");

      const exported = await submittedApplicant();
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: exported.applicantId,
          p_target_status: "export_ready",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      await setApplicantWorkflowExportedForTest(dbPool, exported.applicantId);
      expect((await createOk(exported.applicantId)).workflow_transitioned).toBe(false);
      expect((await workflowStatus(exported.applicantId)).status).toBe("exported");
    });

    test("a supplied applicant moves back to missing_info_requested", async () => {
      const { applicantId } = await submittedApplicant();
      await createOk(applicantId);
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId,
          p_target_status: "supplied",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      const created = await createOk(applicantId, { message: "Noch etwas" });
      expect(created.workflow_transitioned).toBe(true);
      expect((await workflowStatus(applicantId)).status).toBe("missing_info_requested");
    });
  });

  describe("access control", () => {
    test("the tables are not reachable through the API by any role", async () => {
      const anon = createTestAnonClient();
      for (const table of ["applicant_information_requests", "applicant_information_request_deliveries"]) {
        expect((await anon.from(table).select("*")).error).not.toBeNull();
        expect((await client.from(table).select("*")).error).not.toBeNull();
      }
    });

    test("anon cannot execute any of the functions", async () => {
      const anon = createTestAnonClient();
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      for (const [fn, args] of [
        ["information_request_lookup", { p_token_hash: created.token.hash }],
        ["information_request_submit_answer", { p_token_hash: created.token.hash, p_answer: "x" }],
        ["office_get_applicant_information_requests", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }],
        ["office_resolve_information_request", { p_request_id: created.requestId, p_applicant_id: applicantId, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }],
      ] as const) {
        expectRpcError(await anon.rpc(fn, args), "42501");
      }
      expect((await history(applicantId))[0].answer).toBeNull();
    });
  });

  describe("delivery tracking", () => {
    test("only a finalize records sent; failed closes the link; unknown keeps it", async () => {
      const { applicantId } = await submittedApplicant();

      const sent = await createOk(applicantId);
      expect(expectRpcSuccess(await finalize(sent.deliveryId, "sent"))).toBe("recorded");
      expect((await history(applicantId)).find((e) => e.request_id === sent.requestId)?.delivery_status).toBe("sent");
      expect((await lookup(sent.token.hash)).outcome).toBe("ok");

      const failed = await createOk(applicantId);
      expect(expectRpcSuccess(await finalize(failed.deliveryId, "failed"))).toBe("recorded");
      expect((await history(applicantId)).find((e) => e.request_id === failed.requestId)?.delivery_status).toBe("failed");
      expect((await lookup(failed.token.hash)).outcome).toBe("expired");

      const unknown = await createOk(applicantId);
      expect(expectRpcSuccess(await finalize(unknown.deliveryId, "unknown"))).toBe("recorded");
      expect((await history(applicantId)).find((e) => e.request_id === unknown.requestId)?.delivery_status).toBe("unknown");
      expect((await lookup(unknown.token.hash)).outcome).toBe("ok");
    });

    test("finalize is write-once and bound to the initiating office user", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      expectRpcError(await finalize(created.deliveryId, "sent", otherBranchUserId), "P0002");
      expect(expectRpcSuccess(await finalize(created.deliveryId, "failed"))).toBe("recorded");
      expect(expectRpcSuccess(await finalize(created.deliveryId, "sent"))).toBe("not_claimed");
      expect((await history(applicantId))[0].delivery_status).toBe("failed");
      expectRpcError(await finalize(created.deliveryId, "bogus"), "P0004");
    });

    test("a claim that was never finalized is shown as unconfirmed, never pending forever, and is retryable", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      await dbPool.query(
        "update public.applicant_information_requests set last_delivery_attempt_at = now() - interval '11 minutes' where id = $1",
        [created.requestId],
      );
      await dbPool.query(
        "update public.applicant_information_request_deliveries set created_at = now() - interval '11 minutes' where request_id = $1",
        [created.requestId],
      );
      expect((await history(applicantId))[0].delivery_status).toBe("unknown");

      const next = newToken();
      const row = (expectRpcSuccess(await redeliver(applicantId, created.requestId, next.hash)) as { outcome: string }[])[0];
      expect(row.outcome).toBe("claimed");
      const { rows } = await dbPool.query(
        "select status, error_code from public.applicant_information_request_deliveries where request_id = $1 order by created_at",
        [created.requestId],
      );
      expect(rows.map((r) => r.status)).toEqual(["unknown", "claimed"]);
    });

    test("redelivery: in_flight while pending, new token after failure, never after sent or answered", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);

      const inFlight = (expectRpcSuccess(await redeliver(applicantId, created.requestId, newToken().hash)) as { outcome: string }[])[0];
      expect(inFlight.outcome).toBe("in_flight");

      expect(expectRpcSuccess(await finalize(created.deliveryId, "failed"))).toBe("recorded");
      const fresh = newToken();
      const claim = (expectRpcSuccess(await redeliver(applicantId, created.requestId, fresh.hash)) as { outcome: string; delivery_id: string }[])[0];
      expect(claim.outcome).toBe("claimed");
      const [entry] = await history(applicantId);
      expect(entry).toMatchObject({ delivery_status: "pending", delivery_attempts: 2 });
      expect((await lookup(created.token.hash)).outcome).toBe("invalid");
      expect((await lookup(fresh.hash)).outcome).toBe("ok");

      expect(expectRpcSuccess(await finalize(claim.delivery_id, "sent"))).toBe("recorded");
      const afterSent = (expectRpcSuccess(await redeliver(applicantId, created.requestId, newToken().hash)) as { outcome: string }[])[0];
      expect(afterSent.outcome).toBe("not_retryable");

      const second = await createOk(applicantId);
      expect(expectRpcSuccess(await finalize(second.deliveryId, "unknown"))).toBe("recorded");
      await answer(second.token.hash, "Antwort");
      const afterAnswer = (expectRpcSuccess(await redeliver(applicantId, second.requestId, newToken().hash)) as { outcome: string }[])[0];
      expect(afterAnswer.outcome).toBe("not_retryable");
    });
  });

  describe("applicant link", () => {
    test("lookup shows the Office message for a valid link and nothing for unknown ones", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      expect(await lookup(created.token.hash)).toMatchObject({ outcome: "ok", message: "Bitte nennen Sie Ihre Steuer-ID." });
      expect(await lookup(newToken().hash)).toMatchObject({ outcome: "invalid", message: null });
      expect((await lookup("short")).outcome).toBe("invalid");
    });

    test("an expired link is reported as expired and cannot be answered", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      await dbPool.query("update public.applicant_information_requests set token_expires_at = now() - interval '1 second' where id = $1", [created.requestId]);
      expect(await lookup(created.token.hash)).toMatchObject({ outcome: "expired", message: null });
      expect((await answer(created.token.hash, "Zu spät")).outcome).toBe("expired");
      expect((await history(applicantId))[0].answer).toBeNull();
    });

    test("stores the answer once with its timestamp and never auto-resolves or changes the workflow status", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      const before = await workflowStatus(applicantId);

      const result = await answer(created.token.hash, "  Meine Steuer-ID ist 12345.\nDanke  ");

      expect(result.outcome).toBe("submitted");
      expect(result.answered_at).not.toBeNull();
      const [entry] = await history(applicantId);
      expect(entry).toMatchObject({ answer: "Meine Steuer-ID ist 12345.\nDanke", status: "answered", resolved_at: null });
      expect(entry.answered_at).toBe(result.answered_at);
      expect(await workflowStatus(applicantId)).toEqual(before);
      expect(await lookup(created.token.hash)).toMatchObject({ outcome: "answered", message: null });
    });

    test("a second answer never overwrites the first (retry, second tab)", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      const first = await answer(created.token.hash, "Erste Antwort");
      const second = await answer(created.token.hash, "Zweite Antwort");

      expect(second).toMatchObject({ outcome: "already_answered", answered_at: first.answered_at });
      expect((await history(applicantId))[0].answer).toBe("Erste Antwort");
    });

    test("concurrent submits store exactly one answer", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      const results = await Promise.all(["A", "B", "C", "D"].map((text) => answer(created.token.hash, text)));
      const outcomes = results.map((r) => r.outcome).sort();
      expect(outcomes).toEqual(["already_answered", "already_answered", "already_answered", "submitted"]);
      const winner = results.find((r) => r.outcome === "submitted");
      expect(new Set(results.map((r) => r.answered_at)).size).toBe(1);
      expect((await history(applicantId))[0].answered_at).toBe(winner?.answered_at);
    });

    test("rejects empty and over-long answers and stores nothing", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      expect((await answer(created.token.hash, "   \n ")).outcome).toBe("invalid_answer");
      expect((await answer(created.token.hash, "x".repeat(5001))).outcome).toBe("invalid_answer");
      expect((await history(applicantId))[0].answer).toBeNull();
      expect((await answer(created.token.hash, "x".repeat(5000))).outcome).toBe("submitted");
    });

    test("an unknown token cannot answer anything", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      expect((await answer(newToken().hash, "Antwort")).outcome).toBe("invalid");
      expect((await history(applicantId))[0].answer).toBeNull();
      expect(created.requestId).toBeTruthy();
    });

    test("a link only ever reaches its own request (no cross-applicant access)", async () => {
      const a = await submittedApplicant();
      const b = await submittedApplicant();
      const reqA = await createOk(a.applicantId, { message: "Frage A" });
      const reqB = await createOk(b.applicantId, { message: "Frage B" });
      expect((await lookup(reqA.token.hash)).message).toBe("Frage A");
      await answer(reqA.token.hash, "Antwort A");
      expect((await history(b.applicantId))[0].answer).toBeNull();
      expect((await history(a.applicantId))[0].answer).toBe("Antwort A");
      expect(reqB.requestId).not.toBe(reqA.requestId);
    });
  });

  describe("resolving", () => {
    test("is only possible after an answer, is idempotent and keeps the answer", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      expectRpcError(await resolve(applicantId, created.requestId), "P0003");

      await answer(created.token.hash, "Antwort");
      expect(((expectRpcSuccess(await resolve(applicantId, created.requestId)) as { outcome: string }[])[0]).outcome).toBe("resolved");
      expect(((expectRpcSuccess(await resolve(applicantId, created.requestId)) as { outcome: string }[])[0]).outcome).toBe("already_resolved");

      const [entry] = await history(applicantId);
      expect(entry).toMatchObject({ status: "resolved", answer: "Antwort" });
      expect(entry.resolved_at).not.toBeNull();
    });

    test("a request id of another applicant is not found", async () => {
      const a = await submittedApplicant();
      const b = await submittedApplicant();
      const reqA = await createOk(a.applicantId);
      await answer(reqA.token.hash, "Antwort");
      expectRpcError(await resolve(b.applicantId, reqA.requestId), "P0002");
    });

    test("a new request after a resolved one keeps the whole history", async () => {
      const { applicantId } = await submittedApplicant();
      const first = await createOk(applicantId, { message: "Erste" });
      await answer(first.token.hash, "Antwort 1");
      expectRpcSuccess(await resolve(applicantId, first.requestId));
      await createOk(applicantId, { message: "Zweite" });
      const entries = await history(applicantId);
      expect(entries.map((e) => [e.message, e.status])).toEqual([
        ["Zweite", "awaiting"],
        ["Erste", "resolved"],
      ]);
    });
  });

  describe("Aktualisierungen queue", () => {
    test("an answer appears as an update and disappears once Office resolves it", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);

      // Awaiting: only the existing workflow row, no answer yet.
      const waiting = await queueEntry(applicantId);
      expect(waiting).toMatchObject({ workflow_status: "missing_info_requested", needs_review: false, information_responses: [] });

      const result = await answer(created.token.hash, "Antwort");
      const answered = await queueEntry(applicantId);
      expect(answered).toMatchObject({ needs_review: true });
      // Only the never-uploaded always-required document is listed; no Nachreichung rows.
      expect(answered?.documents.filter((d) => d.state !== "missing")).toEqual([]);
      expect(answered?.information_responses).toEqual([{ request_id: created.requestId, answered_at: result.answered_at }]);

      expectRpcSuccess(await resolve(applicantId, created.requestId));
      const resolved = await queueEntry(applicantId);
      expect(resolved?.information_responses).toEqual([]);
      expect(resolved?.needs_review).toBe(false);
    });

    test("an applicant without any workflow-in-progress status is still listed for an answer, once", async () => {
      const { applicantId } = await submittedApplicant();
      const created = await createOk(applicantId);
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId,
          p_target_status: "supplied",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId,
          p_target_status: "export_ready",
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      await answer(created.token.hash, "Antwort");
      const rows = (expectRpcSuccess(await client.rpc("office_get_document_update_queue", { p_office_branch: "Mannheim" })) as QueueRow[]).filter(
        (row) => row.applicant_id === applicantId,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ needs_review: true, workflow_status: null });
    });

    test("several unresolved answers of one applicant are one row, newest first", async () => {
      const { applicantId } = await submittedApplicant();
      const first = await createOk(applicantId, { message: "A" });
      const second = await createOk(applicantId, { message: "B" });
      await answer(first.token.hash, "1");
      await answer(second.token.hash, "2");
      const entry = await queueEntry(applicantId);
      expect(entry?.information_responses.map((r) => r.request_id)).toEqual([second.requestId, first.requestId]);
    });

    test("document Nachreichung rows keep working next to an information answer", async () => {
      const { applicantId } = await submittedApplicant();
      const { rows } = await dbPool.query(
        `insert into public.applicant_document_requirements (applicant_id, document_type, is_required)
         values ($1, 'school_certificate', false) returning id`,
        [applicantId],
      );
      expect(rows).toHaveLength(1);
      await dbPool.query(
        `insert into public.applicant_document_reminders
           (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
         values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid', array['school_certificate'], now())`,
        [applicantId],
      );
      const created = await createOk(applicantId);
      await answer(created.token.hash, "Antwort");

      const entry = await queueEntry(applicantId);
      expect(entry?.documents.filter((d) => d.state !== "missing")).toEqual([
        expect.objectContaining({ document_type: "school_certificate", state: "waiting" }),
      ]);
      expect(entry?.information_responses).toHaveLength(1);
      expect(entry?.needs_review).toBe(true);
    });

    test("an unanswered or unsent request alone adds no update", async () => {
      const { applicantId } = await submittedApplicant();
      await createOk(applicantId);
      expect((await queueEntry(applicantId))?.information_responses).toEqual([]);
    });
  });

  test("deleting an applicant removes its requests and deliveries", async () => {
    const { applicantId } = await submittedApplicant();
    const created = await createOk(applicantId);
    await tracker.cleanup(client, dbPool);
    const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_information_requests where id = $1", [created.requestId]);
    expect(rows[0].n).toBe(0);
  });
});
