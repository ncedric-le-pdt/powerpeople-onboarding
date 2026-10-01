import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
} from "../../helpers/database";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Ticket P1-C — Office "Einladungen": office_list_zvoove_invitations,
// office_correct_zvoove_inbound_email and
// zvoove_inbound_claimed_email_correction. Every row this file creates
// carries a per-run resource-id prefix, and every list assertion
// searches by that prefix, so rows written concurrently by other
// integration files never affect these assertions.

const MANNHEIM_OFFICE_ID = 100;
// A second, test-only office mapped to another branch — created and
// removed by this file (zvoove_office_branches has no application
// writer).
const OTHER_BRANCH_OFFICE_ID = 987_654;

type ListItem = {
  inbound_candidate_id: string;
  zvoove_resource_id: string;
  inbound_status: string;
  applicant_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  personalnummer: string | null;
  invitation_status: string | null;
  invitation_error_code: string | null;
  invitation_sent_at: string | null;
  latest_attempt_status: string | null;
  latest_attempt_error_code: string | null;
  corrected_email: string | null;
  corrected_by_name: string | null;
  category: string;
  claim_token?: unknown;
};

describe.skipIf(!hasIsolatedTestEnvironment)("office Einladungen (Ticket P1-C)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const prefix = `einl-${randomUUID().slice(0, 8)}-`;
  const officeEmail = generateSyntheticOfficeEmail();
  const otherBranchOfficeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherBranchOfficeUserId: string;
  const trackedCandidateIds: string[] = [];
  const trackedApplicantIds: string[] = [];
  let counter = 0;

  function nextResourceId(): string {
    counter += 1;
    return `${prefix}${counter}`;
  }

  function uniqueEmail(): string {
    return `einladungen-${randomUUID()}@example.invalid`;
  }

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    await dbPool.query(
      "insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Hannover') on conflict do nothing",
      [OTHER_BRANCH_OFFICE_ID],
    );
    officeUserId = (
      await ensureTestOfficeUser(client, { email: officeEmail, password: randomUUID(), fullName: "Einladungen Office", branch: "Mannheim" })
    ).userId;
    otherBranchOfficeUserId = (
      await ensureTestOfficeUser(client, { email: otherBranchOfficeEmail, password: randomUUID(), branch: "Hannover" })
    ).userId;
  });

  afterEach(async () => {
    if (trackedCandidateIds.length > 0) {
      // Cascades to zvoove_inbound_email_corrections and applicant_invitations.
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
    await deleteTestOfficeUser(client, otherBranchOfficeEmail);
    await dbPool.end();
  });

  // Direct insert: a blocked/intermediate inbound state exactly as the
  // processing pipeline leaves it (the pipeline itself is covered by
  // zvoove-inbound.test.ts).
  async function insertInbound(status: string, officeId: number | null = MANNHEIM_OFFICE_ID, createdAt?: string) {
    const resourceId = nextResourceId();
    const { rows } = await dbPool.query<{ id: string }>(
      `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, last_error_code, attempt_count, last_attempted_at, created_at)
       values ($1, $2, $3, $3, 1, now(), coalesce($4::timestamptz, now())) returning id`,
      [resourceId, officeId, status, createdAt ?? null],
    );
    trackedCandidateIds.push(rows[0].id);
    return { id: rows[0].id, resourceId };
  }

  async function claimInbound(id: string): Promise<string> {
    const rows = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: id })) as { claim_token: string }[];
    expect(rows).toHaveLength(1);
    return rows[0].claim_token;
  }

  async function importClaimed(id: string, resourceId: string, claimToken: string, email: string, lastName: string) {
    return client.rpc("zvoove_inbound_import_candidate", {
      p_inbound_candidate_id: id,
      p_claim_token: claimToken,
      p_personalnummer: resourceId,
      p_zvoove_resource_id: resourceId,
      p_zvoove_office_id: MANNHEIM_OFFICE_ID,
      p_first_name: "Eva",
      p_last_name: lastName,
      p_email: email,
      p_phone: null,
      p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      p_personalnummer_source: "candidate_id",
    });
  }

  // Real pipeline: discover -> claim -> import -> reconcile -> claim
  // invitation -> attempt -> finalize.
  async function importedWithInvitation(outcome: "sent" | "failed" | "pending", lastName: string) {
    const resourceId = nextResourceId();
    const discovered = expectRpcSuccess(
      await client.rpc("zvoove_inbound_discover_candidate_unleased", { p_zvoove_resource_id: resourceId }),
    ) as { id: string }[];
    const inboundId = discovered[0].id;
    trackedCandidateIds.push(inboundId);
    const claimToken = await claimInbound(inboundId);
    const email = uniqueEmail();
    const imported = expectRpcSuccess(await importClaimed(inboundId, resourceId, claimToken, email, lastName)) as {
      applicant_id: string;
    }[];
    trackedApplicantIds.push(imported[0].applicant_id);
    const applicantId = imported[0].applicant_id;

    // Same row zvoove_invitation_reconcile() would create, but only for this
    // candidate: the global reconcile would also create rows for other test
    // files' candidates running in parallel and race their assertions.
    await dbPool.query(
      `insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
       values ($1, $2, 'pending') on conflict (zvoove_inbound_candidate_id) do nothing`,
      [inboundId, applicantId],
    );
    const { rows: invitationRows } = await dbPool.query<{ id: string }>(
      "select id from public.applicant_invitations where zvoove_inbound_candidate_id = $1",
      [inboundId],
    );
    const invitationId = invitationRows[0].id;

    if (outcome !== "pending") {
      const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as {
        claim_token: string;
      }[];
      const invitationToken = claimed[0].claim_token;
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitationId,
          p_claim_token: invitationToken,
          p_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
          p_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      ) as { attempt_id: string }[];
      expectRpcSuccess(
        await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: invitationToken,
          p_status: outcome,
          p_error_code: outcome === "failed" ? "provider_error" : null,
        }),
      );
    }

    return { inboundId, resourceId, applicantId: imported[0].applicant_id, email, invitationId };
  }

  async function list(params: { search?: string | null; category?: string | null; branch?: string | null; page?: number } = {}) {
    return client.rpc("office_list_zvoove_invitations", {
      p_search: params.search === undefined ? prefix : params.search,
      p_category: params.category ?? null,
      p_page: params.page ?? 1,
      p_page_size: 100,
      p_office_branch: params.branch === undefined ? "Mannheim" : params.branch,
    });
  }

  async function listItems(params: Parameters<typeof list>[0] = {}): Promise<{ items: ListItem[]; total: number }> {
    const rows = expectRpcSuccess(await list(params)) as { items: ListItem[]; total_count: number }[];
    expect(rows).toHaveLength(1);
    return { items: rows[0].items, total: Number(rows[0].total_count) };
  }

  async function correct(id: string, email: string, userId = officeUserId, branch = "Mannheim") {
    return client.rpc("office_correct_zvoove_inbound_email", {
      p_inbound_candidate_id: id,
      p_email: email,
      p_office_user_id: userId,
      p_office_branch: branch,
    });
  }

  async function correctionRows(inboundId: string) {
    const { rows } = await dbPool.query<{ email: string; corrected_by: string | null }>(
      "select email, corrected_by from public.zvoove_inbound_email_corrections where zvoove_inbound_candidate_id = $1 order by created_at, id",
      [inboundId],
    );
    return rows;
  }

  describe("office_list_zvoove_invitations", () => {
    test("rejects a missing branch, an unknown category and an out-of-range page size (P0004)", async () => {
      expectRpcError(await list({ branch: null }), "P0004");
      expectRpcError(await list({ category: "everything" }), "P0004");
      expectRpcError(
        await client.rpc("office_list_zvoove_invitations", { p_page_size: 101, p_office_branch: "Mannheim" }),
        "P0004",
      );
    });

    test("shows sent, failed, pending, email_missing and identity_conflict rows with Office-relevant fields only", async () => {
      const sent = await importedWithInvitation("sent", `Sent${prefix}`);
      const failed = await importedWithInvitation("failed", `Failed${prefix}`);
      const pending = await importedWithInvitation("pending", `Pending${prefix}`);
      const emailMissing = await insertInbound("email_missing");
      const conflict = await insertInbound("identity_conflict");

      const { items, total } = await listItems();
      expect(total).toBe(5);
      const byId = new Map(items.map((item) => [item.inbound_candidate_id, item]));

      expect(byId.get(sent.inboundId)).toMatchObject({
        inbound_status: "imported",
        applicant_id: sent.applicantId,
        first_name: "Eva",
        email: sent.email,
        personalnummer: sent.resourceId,
        invitation_status: "sent",
        latest_attempt_status: "sent",
        category: "sent",
      });
      expect(byId.get(sent.inboundId)?.invitation_sent_at).not.toBeNull();

      expect(byId.get(failed.inboundId)).toMatchObject({
        invitation_status: "failed",
        invitation_error_code: "provider_error",
        latest_attempt_error_code: "provider_error",
        category: "invitation_failed",
      });
      expect(byId.get(pending.inboundId)).toMatchObject({ invitation_status: "pending", category: "pending" });
      expect(byId.get(emailMissing.id)).toMatchObject({
        inbound_status: "email_missing",
        applicant_id: null,
        email: null,
        category: "action_required",
      });
      expect(byId.get(conflict.id)).toMatchObject({ inbound_status: "identity_conflict", category: "action_required" });

      for (const item of items) {
        expect(item).not.toHaveProperty("claim_token");
        expect(item).not.toHaveProperty("recovery_token_id");
        expect(item).not.toHaveProperty("corrected_by");
      }
    });

    test("filters by category and searches by name, email and zvoove-ID", async () => {
      const sent = await importedWithInvitation("sent", `Findme${prefix}`);
      const emailMissing = await insertInbound("email_missing");

      const sentOnly = await listItems({ category: "sent" });
      expect(sentOnly.items.map((i) => i.inbound_candidate_id)).toEqual([sent.inboundId]);

      const actionRequired = await listItems({ category: "action_required" });
      expect(actionRequired.items.map((i) => i.inbound_candidate_id)).toEqual([emailMissing.id]);

      expect((await listItems({ search: `Findme${prefix}` })).items.map((i) => i.inbound_candidate_id)).toEqual([sent.inboundId]);
      expect((await listItems({ search: sent.email.toUpperCase() })).items.map((i) => i.inbound_candidate_id)).toEqual([sent.inboundId]);
      expect((await listItems({ search: emailMissing.resourceId })).items.map((i) => i.inbound_candidate_id)).toEqual([
        emailMissing.id,
      ]);
    });

    test("orders newest discovered candidate first", async () => {
      const older = await insertInbound("email_missing", MANNHEIM_OFFICE_ID, "2026-01-01T00:00:00Z");
      const newer = await insertInbound("email_missing", MANNHEIM_OFFICE_ID, "2026-02-01T00:00:00Z");

      const { items } = await listItems();
      expect(items.map((i) => i.inbound_candidate_id)).toEqual([newer.id, older.id]);
    });

    test("branch isolation: another branch's, unmapped and not-yet-classified candidates are never listed", async () => {
      const otherBranch = await insertInbound("email_missing", OTHER_BRANCH_OFFICE_ID);
      await insertInbound("office_unmapped", 424_242);
      await insertInbound("candidate_not_found", null);
      const own = await insertInbound("email_missing");
      // Imported rows carry no inbound office id — scoped by the applicant's own branch.
      const ownImported = await importedWithInvitation("sent", `Branch${prefix}`);

      const mannheim = await listItems();
      expect(mannheim.items.map((i) => i.inbound_candidate_id).sort()).toEqual([own.id, ownImported.inboundId].sort());

      const hannover = await listItems({ branch: "Hannover" });
      expect(hannover.items.map((i) => i.inbound_candidate_id)).toEqual([otherBranch.id]);
    });

    test("anon and authenticated-role callers cannot execute it", async () => {
      const anon = createTestAnonClient();
      expectPermissionDenied(
        await anon.rpc("office_list_zvoove_invitations", { p_office_branch: "Mannheim" }),
      );
    });
  });

  describe("office_correct_zvoove_inbound_email", () => {
    test("records a normalized correction with the acting Office user, visible in the list", async () => {
      const candidate = await insertInbound("email_missing");

      const rows = expectRpcSuccess(await correct(candidate.id, "  New.Person@Example.INVALID ")) as { outcome: string }[];
      expect(rows).toEqual([{ outcome: "recorded" }]);

      expect(await correctionRows(candidate.id)).toEqual([{ email: "new.person@example.invalid", corrected_by: officeUserId }]);
      const { items } = await listItems();
      expect(items[0]).toMatchObject({
        corrected_email: "new.person@example.invalid",
        corrected_by_name: "Einladungen Office",
        inbound_status: "email_missing",
      });
    });

    test("resubmitting the same email is idempotent; a different email adds a history row", async () => {
      const candidate = await insertInbound("email_missing");
      const first = uniqueEmail();
      const second = uniqueEmail();

      expectRpcSuccess(await correct(candidate.id, first));
      expect(expectRpcSuccess(await correct(candidate.id, first.toUpperCase()))).toEqual([{ outcome: "recorded" }]);
      expect(await correctionRows(candidate.id)).toHaveLength(1);

      expectRpcSuccess(await correct(candidate.id, second));
      expect((await correctionRows(candidate.id)).map((r) => r.email)).toEqual([first, second]);
    });

    test("rejects an invalid email (P0004) without writing anything", async () => {
      const candidate = await insertInbound("email_missing");
      for (const bad of ["", "   ", "no-at-sign", "a@b", "two@@example.invalid", "sp ace@example.invalid"]) {
        expectRpcError(await correct(candidate.id, bad), "P0004");
      }
      expect(await correctionRows(candidate.id)).toEqual([]);
    });

    test("duplicate normalized email protection: an address already used by an applicant is refused", async () => {
      const applicant = await createSyntheticApplicant(client);
      trackedApplicantIds.push(applicant.applicantId);
      const candidate = await insertInbound("email_missing");

      const rows = expectRpcSuccess(await correct(candidate.id, `  ${applicant.email.toUpperCase()} `));
      expect(rows).toEqual([{ outcome: "email_in_use" }]);
      expect(await correctionRows(candidate.id)).toEqual([]);
    });

    test("an address pending as another candidate's effective correction is refused; a superseded one is not", async () => {
      const first = await insertInbound("email_missing");
      const second = await insertInbound("email_missing");
      const shared = uniqueEmail();

      expectRpcSuccess(await correct(first.id, shared));
      expect(expectRpcSuccess(await correct(second.id, shared))).toEqual([{ outcome: "email_in_use" }]);

      // The first candidate's correction is superseded — the address is free again.
      expectRpcSuccess(await correct(first.id, uniqueEmail()));
      expect(expectRpcSuccess(await correct(second.id, shared))).toEqual([{ outcome: "recorded" }]);
    });

    test.each(["imported", "identity_conflict", "candidate_data_incomplete", "discovered", "processing_failed"])(
      "a %s candidate is not correctable — nothing is written",
      async (status) => {
        const candidate = await insertInbound(status);
        expect(expectRpcSuccess(await correct(candidate.id, uniqueEmail()))).toEqual([{ outcome: "not_correctable" }]);
        expect(await correctionRows(candidate.id)).toEqual([]);
      },
    );

    test("another branch's candidate, an unknown candidate and a mismatched office user are all P0002", async () => {
      const otherBranch = await insertInbound("email_missing", OTHER_BRANCH_OFFICE_ID);
      const own = await insertInbound("email_missing");

      expectRpcError(await correct(otherBranch.id, uniqueEmail()), "P0002");
      expectRpcError(await correct(randomUUID(), uniqueEmail()), "P0002");
      // Hannover office user claiming Mannheim.
      expectRpcError(await correct(own.id, uniqueEmail(), otherBranchOfficeUserId, "Mannheim"), "P0002");
      expectRpcError(await correct(own.id, uniqueEmail(), randomUUID(), "Mannheim"), "P0002");
      expect(await correctionRows(otherBranch.id)).toEqual([]);
      expect(await correctionRows(own.id)).toEqual([]);
    });

    test("requires office user and branch (P0004)", async () => {
      const candidate = await insertInbound("email_missing");
      expectRpcError(
        await client.rpc("office_correct_zvoove_inbound_email", { p_inbound_candidate_id: candidate.id, p_email: uniqueEmail() }),
        "P0004",
      );
    });

    test("no unauthorized mutation: anon cannot execute it, and nobody but the RPCs can read corrected emails", async () => {
      const candidate = await insertInbound("email_missing");
      expectRpcSuccess(await correct(candidate.id, uniqueEmail()));
      const anon = createTestAnonClient();

      expectPermissionDenied(
        await anon.rpc("office_correct_zvoove_inbound_email", {
          p_inbound_candidate_id: candidate.id,
          p_email: uniqueEmail(),
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      expectPermissionDenied(await anon.from("zvoove_inbound_email_corrections").select("id"));
      expectPermissionDenied(await anon.rpc("zvoove_inbound_claimed_email_correction", { p_id: candidate.id, p_claim_token: randomUUID() }));
      // service_role: non-PII columns only.
      expect((await client.from("zvoove_inbound_email_corrections").select("id, created_at")).error).toBeNull();
      expectPermissionDenied(await client.from("zvoove_inbound_email_corrections").select("email"));
      expectPermissionDenied(
        await client.from("zvoove_inbound_email_corrections").insert({ zvoove_inbound_candidate_id: candidate.id, email: "x@example.invalid" }),
      );
    });

    test("anon/authenticated/public hold no privilege on the table or the new functions", async () => {
      const { rows } = await dbPool.query<{ grantee: string; privilege_type: string }>(
        `select grantee, privilege_type from information_schema.role_table_grants
         where table_schema = 'public' and table_name = 'zvoove_inbound_email_corrections'
           and grantee in ('anon', 'authenticated', 'PUBLIC')`,
      );
      expect(rows).toEqual([]);

      const { rows: fnRows } = await dbPool.query<{ proname: string; anon: boolean; authn: boolean; pub: boolean; definer: boolean; config: string[] | null }>(
        `select p.proname,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as authn,
                exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as pub,
                p.prosecdef as definer,
                p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname in ('office_list_zvoove_invitations', 'office_correct_zvoove_inbound_email', 'zvoove_inbound_claimed_email_correction')`,
      );
      expect(fnRows).toHaveLength(3);
      for (const fn of fnRows) {
        expect(fn).toMatchObject({ anon: false, authn: false, pub: false, definer: true });
        expect(fn.config).toEqual(['search_path=""']);
      }
    });
  });

  describe("correction -> existing import pipeline", () => {
    test("zvoove_inbound_claimed_email_correction is claim-fenced and returns only the newest correction", async () => {
      const candidate = await insertInbound("email_missing");
      const older = uniqueEmail();
      const newer = uniqueEmail();

      expectRpcError(
        await client.rpc("zvoove_inbound_claimed_email_correction", { p_id: candidate.id, p_claim_token: randomUUID() }),
        "P0002",
      );

      const token = await claimInbound(candidate.id);
      expect(
        expectRpcSuccess(await client.rpc("zvoove_inbound_claimed_email_correction", { p_id: candidate.id, p_claim_token: token })),
      ).toEqual([]);

      await dbPool.query("update public.zvoove_inbound_candidates set claim_token = null, claimed_at = null where id = $1", [candidate.id]);
      expectRpcSuccess(await correct(candidate.id, older));
      expectRpcSuccess(await correct(candidate.id, newer));
      const token2 = await claimInbound(candidate.id);
      expect(
        expectRpcSuccess(await client.rpc("zvoove_inbound_claimed_email_correction", { p_id: candidate.id, p_claim_token: token2 })),
      ).toEqual([{ email: newer }]);
    });

    test("a corrected candidate imports normally and becomes eligible for the existing invitation workflow", async () => {
      const candidate = await insertInbound("email_missing");
      const corrected = uniqueEmail();
      expectRpcSuccess(await correct(candidate.id, corrected));

      const token = await claimInbound(candidate.id);
      const email = (
        expectRpcSuccess(await client.rpc("zvoove_inbound_claimed_email_correction", { p_id: candidate.id, p_claim_token: token })) as {
          email: string;
        }[]
      )[0].email;
      const imported = expectRpcSuccess(await importClaimed(candidate.id, candidate.resourceId, token, email, `Corr${prefix}`)) as {
        applicant_id: string;
      }[];
      trackedApplicantIds.push(imported[0].applicant_id);

      expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));
      const { items } = await listItems({ search: candidate.resourceId });
      expect(items[0]).toMatchObject({
        inbound_status: "imported",
        applicant_id: imported[0].applicant_id,
        email: corrected,
        invitation_status: "pending",
        category: "pending",
      });

      // No duplicate invitation: reconciling again never adds a second lifecycle row.
      expectRpcSuccess(await client.rpc("zvoove_invitation_reconcile"));
      const { rows: invitationRows } = await dbPool.query(
        "select id from public.applicant_invitations where zvoove_inbound_candidate_id = $1",
        [candidate.id],
      );
      expect(invitationRows).toHaveLength(1);

      // Once imported, the correction is closed.
      expect(expectRpcSuccess(await correct(candidate.id, uniqueEmail()))).toEqual([{ outcome: "not_correctable" }]);
    });

    test("an applicant created with the same email after the correction still blocks import (P0003) — never merged", async () => {
      const candidate = await insertInbound("email_missing");
      const contested = uniqueEmail();
      expectRpcSuccess(await correct(candidate.id, contested));

      const racer = await createSyntheticApplicant(client, { email: contested });
      trackedApplicantIds.push(racer.applicantId);

      const token = await claimInbound(candidate.id);
      expectRpcError(await importClaimed(candidate.id, candidate.resourceId, token, contested, `Race${prefix}`), "P0003");

      const { rows } = await dbPool.query<{ n: string }>(
        "select count(*) as n from public.applicants where lower(btrim(email)) = $1",
        [contested],
      );
      expect(Number(rows[0].n)).toBe(1);
      const { rows: inbound } = await dbPool.query<{ applicant_id: string | null }>(
        "select applicant_id from public.zvoove_inbound_candidates where id = $1",
        [candidate.id],
      );
      expect(inbound[0].applicant_id).toBeNull();
    });
  });
});
