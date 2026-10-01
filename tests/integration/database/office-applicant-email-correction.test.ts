import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Office Einladungen — correcting a wrong email of an imported applicant:
// office_correct_applicant_email and office_request_zvoove_invitation_resend.
// Every row carries a per-run prefix and is removed afterwards.

const MANNHEIM_OFFICE_ID = 100;
const OTHER_BRANCH_OFFICE_ID = 987_655;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe.skipIf(!hasIsolatedTestEnvironment)("office applicant email correction", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const prefix = `aec-${randomUUID().slice(0, 8)}-`;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherOfficeUserId: string;
  const trackedCandidateIds: string[] = [];
  const trackedApplicantIds: string[] = [];
  let counter = 0;

  const uniqueEmail = () => `aec-${randomUUID()}@example.invalid`;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    await dbPool.query(
      "insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Hannover') on conflict do nothing",
      [OTHER_BRANCH_OFFICE_ID],
    );
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: randomUUID(), fullName: "Korrektur Office", branch: "Mannheim" })).userId;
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
    await dbPool.query("delete from public.zvoove_office_branches where zvoove_office_id = $1", [OTHER_BRANCH_OFFICE_ID]);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherOfficeEmail);
    await dbPool.end();
  });

  /** Real pipeline: discover -> claim -> import -> reconcile. Optionally send (with a known raw token). */
  async function imported(opts: { send?: "sent" | "failed"; email?: string } = {}) {
    counter += 1;
    const resourceId = `${prefix}${counter}`;
    const discovered = expectRpcSuccess(
      await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
    ) as { id: string }[];
    const inboundId = discovered[0].id;
    trackedCandidateIds.push(inboundId);
    const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as { claim_token: string }[];
    const email = opts.email ?? uniqueEmail();
    const importRows = expectRpcSuccess(
      await client.rpc("zvoove_inbound_import_candidate", {
        p_inbound_candidate_id: inboundId,
        p_claim_token: claim[0].claim_token,
        p_personalnummer: resourceId,
        p_zvoove_resource_id: resourceId,
        p_zvoove_office_id: MANNHEIM_OFFICE_ID,
        p_first_name: "Eva",
        p_last_name: `Korr${prefix}`,
        p_email: email,
        p_phone: null,
        p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
        p_personalnummer_source: "candidate_id",
      }),
    ) as { applicant_id: string }[];
    const applicantId = importRows[0].applicant_id;
    trackedApplicantIds.push(applicantId);
    // Same row zvoove_invitation_reconcile() would create, but only for this
    // candidate: the global reconcile would also create rows for other test
    // files' candidates running in parallel and race their assertions.
    await dbPool.query(
      `insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
       values ($1, $2, 'pending') on conflict (zvoove_inbound_candidate_id) do nothing`,
      [inboundId, applicantId],
    );
    const { rows } = await dbPool.query<{ id: string }>(
      "select id from public.applicant_invitations where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    const invitationId = rows[0].id;
    let rawToken: string | null = null;
    if (opts.send) {
      rawToken = randomUUID();
      await sendAttempt(invitationId, rawToken, opts.send);
    }
    return { inboundId, applicantId, invitationId, email, rawToken };
  }

  async function sendAttempt(invitationId: string, rawToken: string, outcome: "sent" | "failed") {
    const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as { claim_token: string }[];
    const attempt = expectRpcSuccess(
      await client.rpc("create_zvoove_invitation_attempt", {
        p_invitation_id: invitationId,
        p_claim_token: claimed[0].claim_token,
        p_token_hash: sha256(rawToken),
        p_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ) as { attempt_id: string }[];
    expectRpcSuccess(
      await client.rpc("finalize_zvoove_invitation_attempt", {
        p_attempt_id: attempt[0].attempt_id,
        p_claim_token: claimed[0].claim_token,
        p_status: outcome,
        p_error_code: outcome === "failed" ? "provider_error" : null,
      }),
    );
  }

  async function correct(inboundId: string, email: string, userId = officeUserId, branch = "Mannheim") {
    return client.rpc("office_correct_applicant_email", {
      p_inbound_candidate_id: inboundId,
      p_email: email,
      p_office_user_id: userId,
      p_office_branch: branch,
    });
  }

  async function resend(inboundId: string, userId = officeUserId, branch = "Mannheim") {
    return client.rpc("office_request_zvoove_invitation_resend", {
      p_inbound_candidate_id: inboundId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });
  }

  async function applicantEmail(applicantId: string) {
    return (await dbPool.query<{ email: string }>("select email from public.applicants where id = $1", [applicantId])).rows[0].email;
  }

  async function invitation(invitationId: string) {
    return (
      await dbPool.query<{ status: string; attempts: number; resend_requested_by: string | null; resend_requested_at: string | null }>(
        `select ai.status, ai.resend_requested_by, ai.resend_requested_at,
                (select count(*)::int from public.applicant_invitation_attempts x where x.invitation_id = ai.id) as attempts
         from public.applicant_invitations ai where ai.id = $1`,
        [invitationId],
      )
    ).rows[0];
  }

  async function auditRows(inboundId: string) {
    return (
      await dbPool.query(
        `select correction_kind, email, previous_email, applicant_id, corrected_by
         from public.zvoove_inbound_email_corrections where zvoove_inbound_candidate_id = $1 order by created_at, id`,
        [inboundId],
      )
    ).rows;
  }

  async function consume(rawToken: string) {
    return client.rpc("consume_applicant_recovery_token", {
      p_token_hash: sha256(rawToken),
      p_new_resume_token_id: randomUUID(),
      p_new_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "1"),
    });
  }

  async function recipientOnNextSend(invitationId: string) {
    const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as { claim_token: string }[];
    const recipient = expectRpcSuccess(
      await client.rpc("zvoove_invitation_recipient", { p_invitation_id: invitationId, p_claim_token: claimed[0].claim_token }),
    ) as { email: string }[];
    return { email: recipient[0].email, claimToken: claimed[0].claim_token };
  }

  describe("pending / failed invitation (not yet received)", () => {
    test("a correction updates the recipient, is audited, invalidates nothing usable, and sends nothing", async () => {
      const c = await imported();
      const corrected = uniqueEmail();

      const rows = expectRpcSuccess(await correct(c.inboundId, `  ${corrected.toUpperCase()} `));
      expect(rows).toEqual([{ outcome: "recorded", invitation_was_sent: false }]);

      expect(await applicantEmail(c.applicantId)).toBe(corrected);
      expect(await auditRows(c.inboundId)).toEqual([
        { correction_kind: "applicant_email", email: corrected, previous_email: c.email, applicant_id: c.applicantId, corrected_by: officeUserId },
      ]);
      // Nothing was sent by the correction.
      expect(await invitation(c.invitationId)).toMatchObject({ status: "pending", attempts: 0 });
      // The later, explicit send goes to the corrected address.
      expect((await recipientOnNextSend(c.invitationId)).email).toBe(corrected);
    });

    test("after a failed send, the correction invalidates the earlier token and the next send uses the new address", async () => {
      const c = await imported({ send: "failed" });
      expectRpcSuccess(await correct(c.inboundId, uniqueEmail()));

      expectRpcError(await consume(c.rawToken!), "P0002");
      expect(await invitation(c.invitationId)).toMatchObject({ status: "failed", attempts: 1 });
    });

    test("a blocked (invalid stored email) invitation becomes pending again, still without sending", async () => {
      const c = await imported();
      await dbPool.query("update public.applicant_invitations set status = 'blocked_data' where id = $1", [c.invitationId]);

      expectRpcSuccess(await correct(c.inboundId, uniqueEmail()));

      expect(await invitation(c.invitationId)).toMatchObject({ status: "pending", attempts: 0 });
    });

    test("an invitation being sent right now (claimed) refuses the correction", async () => {
      const c = await imported();
      expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: c.invitationId }));

      expect(expectRpcSuccess(await correct(c.inboundId, uniqueEmail()))).toEqual([
        { outcome: "invitation_in_flight", invitation_was_sent: false },
      ]);
      expect(await applicantEmail(c.applicantId)).toBe(c.email);
    });
  });

  describe("invitation already sent to the old address", () => {
    test("correction does not resend, invalidates the old link, and a resend is only possible explicitly and once", async () => {
      const c = await imported({ send: "sent" });
      const corrected = uniqueEmail();

      expect(expectRpcSuccess(await correct(c.inboundId, corrected))).toEqual([{ outcome: "recorded", invitation_was_sent: true }]);

      // Not resent, still the single original attempt; the old link no longer works.
      expect(await invitation(c.invitationId)).toMatchObject({ status: "sent", attempts: 1 });
      expectRpcError(await consume(c.rawToken!), "P0002");

      // The list tells Office that a new invitation has not been sent yet.
      const list = expectRpcSuccess(
        await client.rpc("office_list_zvoove_invitations", { p_search: `${prefix}`, p_page_size: 100, p_office_branch: "Mannheim" }),
      ) as { items: { inbound_candidate_id: string; email_corrected_after_sent: boolean; email: string; correction_kind: string }[] }[];
      expect(list[0].items.find((i) => i.inbound_candidate_id === c.inboundId)).toMatchObject({
        email_corrected_after_sent: true,
        email: corrected,
        correction_kind: "applicant_email",
      });

      // Explicit resend request: becomes pending, audited, returns the applicant to send to.
      expect(expectRpcSuccess(await resend(c.inboundId))).toEqual([{ applicant_id: c.applicantId }]);
      expect(await invitation(c.invitationId)).toMatchObject({ status: "pending", attempts: 1, resend_requested_by: officeUserId });
      // A second request before the send changes nothing.
      expect(expectRpcSuccess(await resend(c.inboundId))).toEqual([]);

      // The new send goes to the corrected address with a new attempt/token...
      const next = await recipientOnNextSend(c.invitationId);
      expect(next.email).toBe(corrected);
      const newToken = randomUUID();
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: c.invitationId,
          p_claim_token: next.claimToken,
          p_token_hash: sha256(newToken),
          p_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      ) as { attempt_id: string }[];
      expectRpcSuccess(
        await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: next.claimToken,
          p_status: "sent",
          p_error_code: null,
        }),
      );
      // ...after which no further resend is possible for this correction.
      expect(expectRpcSuccess(await resend(c.inboundId))).toEqual([]);
      // Same applicant throughout; the new link works for it.
      const consumed = expectRpcSuccess(await consume(newToken)) as unknown[];
      expect(consumed).toHaveLength(1);
      const { rows } = await dbPool.query("select count(*)::int n from public.applicants where id = $1", [c.applicantId]);
      expect(rows[0].n).toBe(1);
    });

    test("no resend without a correction after the send", async () => {
      const c = await imported({ send: "sent" });
      expect(expectRpcSuccess(await resend(c.inboundId))).toEqual([]);
      expect(await invitation(c.invitationId)).toMatchObject({ status: "sent", resend_requested_by: null });
    });
  });

  describe("onboarding already opened or submitted", () => {
    test("once the link was used (session established), the email can no longer be changed here", async () => {
      const c = await imported({ send: "sent" });
      expectRpcSuccess(await consume(c.rawToken!));

      expect(expectRpcSuccess(await correct(c.inboundId, uniqueEmail()))).toEqual([
        { outcome: "onboarding_started", invitation_was_sent: true },
      ]);
      expect(await applicantEmail(c.applicantId)).toBe(c.email);
      expect(await auditRows(c.inboundId)).toEqual([]);
      expect(expectRpcSuccess(await resend(c.inboundId))).toEqual([]);
    });

    test("progressed past the first step: refused", async () => {
      const c = await imported();
      await dbPool.query("update public.applicants set current_step = 3 where id = $1", [c.applicantId]);

      expect(expectRpcSuccess(await correct(c.inboundId, uniqueEmail()))).toEqual([
        { outcome: "onboarding_started", invitation_was_sent: false },
      ]);
    });

    test.each(["submitted", "completed"])("%s applicant: refused", async (status) => {
      const c = await imported();
      await dbPool.query("update public.applicants set status = $2 where id = $1", [c.applicantId, status]);

      expect(expectRpcSuccess(await correct(c.inboundId, uniqueEmail()))).toEqual([
        { outcome: "onboarding_started", invitation_was_sent: false },
      ]);
      expect(await applicantEmail(c.applicantId)).toBe(c.email);
    });
  });

  describe("validation, duplicates, no merge", () => {
    test("invalid email is rejected (P0004) without change", async () => {
      const c = await imported();
      for (const bad of ["", "no-at-sign", "a@b", "x y@example.invalid"]) {
        expectRpcError(await correct(c.inboundId, bad), "P0004");
      }
      expect(await applicantEmail(c.applicantId)).toBe(c.email);
    });

    test("the same normalized email is a no-op: no change, no audit row", async () => {
      const c = await imported();
      expect(expectRpcSuccess(await correct(c.inboundId, `  ${c.email.toUpperCase()}  `))).toEqual([
        { outcome: "unchanged", invitation_was_sent: false },
      ]);
      expect(await auditRows(c.inboundId)).toEqual([]);
    });

    test("an address of another applicant is refused and nothing is merged", async () => {
      const c = await imported();
      const other = await createSyntheticApplicant(client);
      trackedApplicantIds.push(other.applicantId);

      expect(expectRpcSuccess(await correct(c.inboundId, other.email.toUpperCase()))).toEqual([
        { outcome: "email_in_use", invitation_was_sent: false },
      ]);
      expect(await applicantEmail(c.applicantId)).toBe(c.email);
      expect(await applicantEmail(other.applicantId)).toBe(other.email);
      expect(await auditRows(c.inboundId)).toEqual([]);
    });

    test("an address pending as another candidate's email_missing correction is refused", async () => {
      const c = await imported();
      counter += 1;
      const { rows } = await dbPool.query<{ id: string }>(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, last_error_code)
         values ($1, $2, 'email_missing', 'email_missing') returning id`,
        [`${prefix}${counter}`, MANNHEIM_OFFICE_ID],
      );
      trackedCandidateIds.push(rows[0].id);
      const pending = uniqueEmail();
      expectRpcSuccess(
        await client.rpc("office_correct_zvoove_inbound_email", {
          p_inbound_candidate_id: rows[0].id,
          p_email: pending,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );

      expect(expectRpcSuccess(await correct(c.inboundId, pending))).toEqual([{ outcome: "email_in_use", invitation_was_sent: false }]);
    });

    test("an applicant-level correction never counts as an import override for another candidate", async () => {
      const c = await imported();
      const corrected = uniqueEmail();
      expectRpcSuccess(await correct(c.inboundId, corrected));
      // Moving the address away again frees it; the audit row must not block it as a "pending override".
      expectRpcSuccess(await correct(c.inboundId, uniqueEmail()));
      const d = await imported();
      expect(expectRpcSuccess(await correct(d.inboundId, corrected))).toEqual([{ outcome: "recorded", invitation_was_sent: false }]);
    });
  });

  describe("states that are not edited here", () => {
    test.each(["email_missing", "identity_conflict", "discovered", "candidate_data_incomplete"])(
      "%s (not imported) is not correctable here",
      async (status) => {
        counter += 1;
        const { rows } = await dbPool.query<{ id: string }>(
          `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, last_error_code)
           values ($1, $2, $3, $3) returning id`,
          [`${prefix}${counter}`, MANNHEIM_OFFICE_ID, status],
        );
        trackedCandidateIds.push(rows[0].id);
        expect(expectRpcSuccess(await correct(rows[0].id, uniqueEmail()))).toEqual([
          { outcome: "not_correctable", invitation_was_sent: false },
        ]);
        expect(await auditRows(rows[0].id)).toEqual([]);
      },
    );
  });

  describe("authorization and branch isolation", () => {
    test("cross-branch, unknown candidate and mismatched office user are all P0002", async () => {
      const c = await imported();
      expectRpcError(await correct(c.inboundId, uniqueEmail(), otherOfficeUserId, "Hannover"), "P0002");
      expectRpcError(await correct(c.inboundId, uniqueEmail(), otherOfficeUserId, "Mannheim"), "P0002");
      expectRpcError(await correct(randomUUID(), uniqueEmail()), "P0002");
      expectRpcError(await resend(c.inboundId, otherOfficeUserId, "Hannover"), "P0002");
      expect(await applicantEmail(c.applicantId)).toBe(c.email);
    });

    test("anon cannot execute the new functions or read audit data; service_role cannot read emails directly", async () => {
      const c = await imported();
      expectRpcSuccess(await correct(c.inboundId, uniqueEmail()));
      const anon = createTestAnonClient();
      expectPermissionDenied(
        await anon.rpc("office_correct_applicant_email", {
          p_inbound_candidate_id: c.inboundId,
          p_email: uniqueEmail(),
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expectPermissionDenied(
        await anon.rpc("office_request_zvoove_invitation_resend", {
          p_inbound_candidate_id: c.inboundId,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expectPermissionDenied(await anon.from("zvoove_inbound_email_corrections").select("id"));
      expect((await client.from("zvoove_inbound_email_corrections").select("id, correction_kind, applicant_id")).error).toBeNull();
      expectPermissionDenied(await client.from("zvoove_inbound_email_corrections").select("previous_email"));
      expectPermissionDenied(await client.from("zvoove_inbound_email_corrections").select("email"));
    });

    test("the new functions are SECURITY DEFINER with an empty search_path and no anon/authenticated/public execute", async () => {
      const { rows } = await dbPool.query<{ proname: string; anon: boolean; authn: boolean; pub: boolean; definer: boolean; config: string[] | null }>(
        `select p.proname,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as authn,
                exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as pub,
                p.prosecdef as definer, p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname in ('office_correct_applicant_email', 'office_request_zvoove_invitation_resend',
                             'office_list_zvoove_invitations', 'office_correct_zvoove_inbound_email',
                             'zvoove_inbound_claimed_email_correction')`,
      );
      expect(rows).toHaveLength(5);
      for (const fn of rows) {
        expect(fn).toMatchObject({ anon: false, authn: false, pub: false, definer: true });
        expect(fn.config).toEqual(['search_path=""']);
      }
    });
  });
});
