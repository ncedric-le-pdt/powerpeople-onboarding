import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool, PoolClient } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// "Onboarding not required" suppression (applicant level). Pure database
// tests: every behavior is enforced by RPCs / triggers, never by UI. No email
// is ever sent here — the reminder and invitation paths are exercised at the
// RPC level (claims), never through the services that call Resend.
describe.skipIf(!hasIsolatedTestEnvironment)("applicant onboarding suppression", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  let officeEmail: string;
  let officeUserId: string;
  let otherBranchEmail: string;
  let otherBranchUserId: string;
  const inboundIds: string[] = [];
  const applicantIds: string[] = [];
  let counter = 0;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    officeEmail = generateSyntheticOfficeEmail();
    otherBranchEmail = generateSyntheticOfficeEmail();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherBranchUserId = (
      await ensureTestOfficeUser(client, { email: otherBranchEmail, password: "Test-Password-1!", branch: "Hannover" })
    ).userId;
  });

  afterAll(async () => {
    if (client && officeEmail) await deleteTestOfficeUser(client, officeEmail);
    if (client && otherBranchEmail) await deleteTestOfficeUser(client, otherBranchEmail);
    if (dbPool) await dbPool.end();
  });

  afterEach(async () => {
    // Inbound rows first: their applicant_id FK has no cascade.
    if (inboundIds.length > 0) {
      await dbPool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [inboundIds]);
      inboundIds.length = 0;
    }
    if (applicantIds.length > 0) {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [applicantIds]);
      applicantIds.length = 0;
    }
  });

  /** An imported, in-progress applicant created through the real pre-existing import RPCs. */
  async function createImportedApplicant(options: { firstActivityDaysAgo?: number } = {}) {
    counter += 1;
    const resourceId = `8${Date.now()}${counter}`;
    const email = `suppression-${Date.now()}-${randomUUID()}@example.invalid`;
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
        p_first_name: "Suppression",
        p_last_name: "Testperson",
        p_email: email,
        p_phone: null,
        p_resume_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
        p_personalnummer_source: "candidate_id",
      }),
    ) as { applicant_id: string }[];
    const applicantId = imported[0].applicant_id;
    applicantIds.push(applicantId);

    if (options.firstActivityDaysAgo !== undefined) {
      await dbPool.query(
        "update public.applicants set first_activity_at = now() - make_interval(days => $2), last_activity_at = now() - make_interval(days => $2) where id = $1",
        [applicantId, options.firstActivityDaysAgo],
      );
    }
    return { applicantId, inboundId, resourceId, email };
  }

  /**
   * Runs `fn` inside a transaction that is ALWAYS rolled back. Used for fixtures
   * (export history / export attempts / export claims) that global Office lists
   * read: committing them would be visible to other test files running in
   * parallel.
   */
  async function inRolledBackTransaction<T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await dbPool.connect();
    try {
      await tx.query("begin");
      return await fn(tx);
    } finally {
      await tx.query("rollback").catch(() => undefined);
      tx.release();
    }
  }

  /**
   * zvoove_invitation_reconcile is global by construction, so it can deadlock
   * (40P01) against another test file's concurrent call, or hit a foreign-key
   * violation (23503) when another file deletes an inbound row mid-insert.
   * Retry a bounded number of times; any other error surfaces immediately.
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
   * The pending invitation row zvoove_invitation_reconcile would create — for
   * this one applicant only. (The global reconcile also touches other test
   * files' rows running in parallel; it is only called where reconcile itself
   * is the thing under test.)
   */
  async function createPendingInvitation(inboundId: string, applicantId: string): Promise<string> {
    // Idempotent: another test file's global reconcile may already have created
    // this candidate's row; either way it ends up cleanly 'pending'.
    const { rows } = await dbPool.query(
      `insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
       values ($1, $2, 'pending')
       on conflict (zvoove_inbound_candidate_id)
       do update set status = 'pending', claim_token = null, claimed_at = null, sent_at = null, attempt_count = 0
       returning id`,
      [inboundId, applicantId],
    );
    return rows[0].id as string;
  }

  function suppress(applicantId: string, userId = officeUserId, branch = "Mannheim") {
    return client.rpc("office_suppress_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_office_user_id: userId,
      p_office_branch: branch,
    });
  }

  async function snapshot(applicantId: string) {
    const { rows } = await dbPool.query(
      `select
         (select to_jsonb(a) from public.applicants a where a.id = $1) as applicant,
         (select to_jsonb(p) from public.applicant_profiles p where p.applicant_id = $1) as profile,
         (select to_jsonb(l) from public.zvoove_links l where l.applicant_id = $1) as link,
         (select count(*)::int from public.applicant_documents d where d.applicant_id = $1) as documents,
         (select coalesce(jsonb_agg(to_jsonb(d) order by d.id), '[]'::jsonb) from public.applicant_documents d where d.applicant_id = $1) as document_rows,
         (select coalesce(jsonb_agg(to_jsonb(t) order by t.id), '[]'::jsonb) from public.applicant_recovery_tokens t where t.applicant_id = $1) as token_rows,
         (select coalesce(jsonb_agg(to_jsonb(r) order by r.id), '[]'::jsonb) from public.applicant_document_reminders r where r.applicant_id = $1) as reminders,
         (select count(*)::int from public.applicant_recovery_tokens t where t.applicant_id = $1) as recovery_tokens`,
      [applicantId],
    );
    return rows[0];
  }

  async function reminderCandidates(category = "standard"): Promise<Set<string>> {
    const rows = expectRpcSuccess(
      await client.rpc("internal_list_automatic_reminder_candidates", { p_category: category, p_effective_from: "2000-01-01T00:00:00Z" }),
    ) as { applicant_id: string }[];
    return new Set(rows.map((r) => r.applicant_id));
  }

  async function claimReminder(applicantId: string, email: string) {
    return client.rpc("claim_automatic_document_reminder", {
      p_applicant_id: applicantId,
      p_category: "standard",
      p_recipient_email: email,
      p_missing_document_types: ["passport"],
    });
  }

  describe("the suppression itself", () => {
    test("suppresses, is audited, is idempotent, and changes or deletes nothing about the applicant", async () => {
      const { applicantId } = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      // A pre-existing reminder row must stay exactly as it is.
      await dbPool.query(
        `insert into public.applicant_document_reminders
           (applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types, sent_at)
         values ($1, null, 'automatic_reminder', 'infection_protection', 'sent', 'history@example.invalid', array['passport'], now())`,
        [applicantId],
      );
      await dbPool.query(
        `insert into public.applicant_documents (applicant_id, document_type, storage_path, original_filename, mime_type, file_size, status)
         values ($1, 'passport', $2, 'p.png', 'image/png', 10, 'uploaded')`,
        [applicantId, `suppression-test/${applicantId}.png`],
      );
      await dbPool.query(
        "insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at) values ($1, $2, now() + interval '7 days')",
        [applicantId, createHash("sha256").update(randomUUID()).digest("hex")],
      );
      const before = await snapshot(applicantId);
      expect(before.documents).toBe(1);
      expect(before.recovery_tokens).toBe(1);

      const first = expectRpcSuccess(await suppress(applicantId)) as { outcome: string; reminder_in_flight: boolean }[];
      const second = expectRpcSuccess(await suppress(applicantId)) as { outcome: string }[];

      expect(first[0]).toEqual({ outcome: "suppressed", reminder_in_flight: false });
      expect(second[0].outcome).toBe("already_suppressed");
      expect(await snapshot(applicantId)).toEqual(before);

      const { rows } = await dbPool.query(
        "select reason, suppressed_by, suppressed_at from public.applicant_onboarding_suppressions where applicant_id = $1",
        [applicantId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].reason).toBe("office_not_required");
      expect(rows[0].suppressed_by).toBe(officeUserId);
      expect(rows[0].suppressed_at).not.toBeNull();
    });

    test("only an in-progress applicant who was never exported can be suppressed", async () => {
      const suppressRpc = async (tx: PoolClient, applicantId: string) =>
        (
          await tx.query("select * from public.office_suppress_applicant_onboarding($1, $2, 'Mannheim')", [applicantId, officeUserId])
        ).rows[0].outcome as string;

      const submitted = await createImportedApplicant();
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [
        submitted.applicantId,
      ]);
      expect((expectRpcSuccess(await suppress(submitted.applicantId)) as { outcome: string }[])[0].outcome).toBe("not_suppressible");

      // Export history / attempts exist only inside rolled-back transactions.
      const exported = await createImportedApplicant();
      expect(
        await inRolledBackTransaction(async (tx) => {
          await tx.query(
            "insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'x.zip')",
            [exported.applicantId],
          );
          return suppressRpc(tx, exported.applicantId);
        }),
      ).toBe("not_suppressible");

      const zvooveExported = await createImportedApplicant();
      expect(
        await inRolledBackTransaction(async (tx) => {
          await tx.query(
            "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-1', 'verification_failed')",
            [zvooveExported.applicantId],
          );
          return suppressRpc(tx, zvooveExported.applicantId);
        }),
      ).toBe("not_suppressible");

      for (const status of ["pending", "success", "partial_success", "already_current"]) {
        const withAttempt = await createImportedApplicant();
        expect(
          await inRolledBackTransaction(async (tx) => {
            await tx.query(
              "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-x', $2)",
              [withAttempt.applicantId, status],
            );
            return suppressRpc(tx, withAttempt.applicantId);
          }),
          `export attempt status ${status}`,
        ).toBe("not_suppressible");
      }

      const onlyFailedAttempt = await createImportedApplicant();
      expect(
        await inRolledBackTransaction(async (tx) => {
          await tx.query(
            "insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status) values ($1, 'p-2', 'failed')",
            [onlyFailedAttempt.applicantId],
          );
          return suppressRpc(tx, onlyFailedAttempt.applicantId);
        }),
      ).toBe("suppressed"); // a plain failed attempt wrote nothing to Zvoove; the suppression above was rolled back too

      const { rows } = await dbPool.query(
        "select count(*)::int as n from public.applicant_onboarding_suppressions where applicant_id = any($1::uuid[])",
        [[submitted.applicantId, exported.applicantId, zvooveExported.applicantId, onlyFailedAttempt.applicantId]],
      );
      expect(rows[0].n).toBe(0);
    });

    test("AUTHORIZATION: another branch, a user outside the claimed branch, or an unknown applicant is refused", async () => {
      const { applicantId } = await createImportedApplicant();

      expectRpcError(await suppress(applicantId, otherBranchUserId, "Hannover"), "P0002");
      expectRpcError(await suppress(applicantId, otherBranchUserId, "Mannheim"), "P0002");
      expectRpcError(await suppress(applicantId, randomUUID()), "P0002");
      expectRpcError(await suppress(randomUUID()), "P0002");

      const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_onboarding_suppressions where applicant_id = $1", [
        applicantId,
      ]);
      expect(rows[0].n).toBe(0);
    });
  });

  describe("reminders", () => {
    test("a suppressed applicant is excluded from automatic reminder selection; a normal submitted one stays eligible", async () => {
      // Schedule v2 is anchored on the submission, so only a submitted applicant is ever due; a suppressed one
      // (Nicht angetreten, necessarily not submitted) must stay out whatever happens.
      const suppressed = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      const normal = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '30 hours' where id = $1", [normal.applicantId]);
      const before = await reminderCandidates();
      expect(before.has(suppressed.applicantId)).toBe(false);
      expect(before.has(normal.applicantId)).toBe(true);

      await suppress(suppressed.applicantId);

      const after = await reminderCandidates();
      expect(after.has(suppressed.applicantId)).toBe(false);
      expect(after.has(normal.applicantId)).toBe(true);
      expect((await reminderCandidates("infection_protection")).has(suppressed.applicantId)).toBe(false);
    });

    test("the reminder CLAIM also refuses a suppressed applicant (a stale candidate list cannot slip through)", async () => {
      const suppressed = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      const normal = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      await suppress(suppressed.applicantId);

      expect(expectRpcSuccess(await claimReminder(suppressed.applicantId, suppressed.email)) as unknown[]).toHaveLength(0);
      expect(expectRpcSuccess(await claimReminder(normal.applicantId, normal.email)) as unknown[]).toHaveLength(1);
      const { rows } = await dbPool.query("select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1", [
        suppressed.applicantId,
      ]);
      expect(rows[0].n).toBe(0);
    });

    test("CONCURRENCY: a claim that waits on an in-flight suppression is refused once the suppression commits", async () => {
      const { applicantId, email } = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      const suppressing: PoolClient = await dbPool.connect();
      const claiming: PoolClient = await dbPool.connect();
      try {
        await suppressing.query("begin");
        await suppressing.query("select * from public.office_suppress_applicant_onboarding($1, $2, 'Mannheim')", [
          applicantId,
          officeUserId,
        ]);

        let claimSettled = false;
        const claimPromise = claiming
          .query("select * from public.claim_automatic_document_reminder($1, 'standard', $2, array['passport'])", [applicantId, email])
          .then((result) => {
            claimSettled = true;
            return result;
          });
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(claimSettled).toBe(false); // serialized behind the suppression's row lock

        await suppressing.query("commit");
        const claim = await claimPromise;

        expect(claim.rows).toHaveLength(0);
      } finally {
        await suppressing.query("rollback").catch(() => undefined);
        suppressing.release();
        claiming.release();
      }
    });

    test("CONCURRENCY: a reminder claimed BEFORE the suppression is not recalled; the suppression reports it and no further reminder is claimed", async () => {
      const { applicantId, email } = await createImportedApplicant({ firstActivityDaysAgo: 3 });
      const claiming: PoolClient = await dbPool.connect();
      const suppressing: PoolClient = await dbPool.connect();
      try {
        await claiming.query("begin");
        const claimed = await claiming.query(
          "select * from public.claim_automatic_document_reminder($1, 'standard', $2, array['passport'])",
          [applicantId, email],
        );
        expect(claimed.rows).toHaveLength(1);

        let suppressionSettled = false;
        const suppressPromise = suppressing
          .query("select * from public.office_suppress_applicant_onboarding($1, $2, 'Mannheim')", [applicantId, officeUserId])
          .then((result) => {
            suppressionSettled = true;
            return result;
          });
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(suppressionSettled).toBe(false); // waits for the claiming transaction

        await claiming.query("commit");
        const suppression = await suppressPromise;

        expect(suppression.rows[0]).toEqual({ outcome: "suppressed", reminder_in_flight: true });
        // The in-flight reminder row is untouched (it may still complete once) …
        const { rows } = await dbPool.query(
          "select status from public.applicant_document_reminders where applicant_id = $1 and reminder_type = 'automatic_reminder'",
          [applicantId],
        );
        expect(rows).toEqual([{ status: "claimed" }]);
        // … but nothing further can be claimed, for any category.
        expect(expectRpcSuccess(await claimReminder(applicantId, email)) as unknown[]).toHaveLength(0);
        const infection = await client.rpc("claim_automatic_document_reminder", {
          p_applicant_id: applicantId,
          p_category: "infection_protection",
          p_recipient_email: email,
          p_missing_document_types: ["passport"],
        });
        expect(expectRpcSuccess(infection) as unknown[]).toHaveLength(0);
      } finally {
        await claiming.query("rollback").catch(() => undefined);
        claiming.release();
        suppressing.release();
      }
    });

    test("the Office invitation reminder claim refuses a suppressed applicant but still serves a normal one", async () => {
      const suppressed = await createImportedApplicant();
      const normal = await createImportedApplicant();
      for (const a of [suppressed, normal]) {
        await createPendingInvitation(a.inboundId, a.applicantId);
        await dbPool.query(
          "update public.applicant_invitations set status = 'sent', sent_at = now() - interval '1 day', attempt_count = 1 where applicant_id = $1",
          [a.applicantId],
        );
      }
      await suppress(suppressed.applicantId);

      const remind = (inboundId: string) =>
        client.rpc("office_claim_invitation_reminder", {
          p_inbound_candidate_id: inboundId,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
          p_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
          p_fresh_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });

      expect((expectRpcSuccess(await remind(suppressed.inboundId)) as { outcome: string }[])[0].outcome).toBe("not_eligible");
      expect((expectRpcSuccess(await remind(normal.inboundId)) as { outcome: string }[])[0].outcome).toBe("claimed");
    });
  });

  describe("invitations", () => {
    test("reconciliation creates no invitation for a suppressed applicant but still does for a normal one", async () => {
      const suppressed = await createImportedApplicant();
      const normal = await createImportedApplicant();
      await suppress(suppressed.applicantId);
      // Another test file's global reconcile may have created this applicant's
      // invitation between the import and the suppression; the property under
      // test is that reconcile creates none AFTER the suppression.
      await dbPool.query("delete from public.applicant_invitations where zvoove_inbound_candidate_id = $1", [suppressed.inboundId]);

      await reconcile();

      const { rows } = await dbPool.query(
        "select zvoove_inbound_candidate_id from public.applicant_invitations where zvoove_inbound_candidate_id = any($1::uuid[])",
        [[suppressed.inboundId, normal.inboundId]],
      );
      expect(rows.map((r) => r.zvoove_inbound_candidate_id)).toEqual([normal.inboundId]);
    });

    test("a PENDING invitation of a suppressed applicant can no longer be claimed", async () => {
      const { applicantId, inboundId } = await createImportedApplicant();
      const invitationId = await createPendingInvitation(inboundId, applicantId);

      await suppress(applicantId);

      expect(expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as unknown[]).toHaveLength(0);
    });

    test("suppression between claim and send is caught by the pre-send check: still owned, no longer eligible", async () => {
      const { applicantId, inboundId } = await createImportedApplicant();
      const invitationId = await createPendingInvitation(inboundId, applicantId);
      const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as {
        claim_token: string;
      }[];
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitationId,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: createHash("sha256").update(randomUUID()).digest("hex"),
          p_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
      ) as { attempt_id: string }[];
      const verify = async () =>
        (
          expectRpcSuccess(
            await client.rpc("verify_zvoove_invitation_attempt_ownership", {
              p_invitation_id: invitationId,
              p_claim_token: claimed[0].claim_token,
              p_attempt_id: attempt[0].attempt_id,
            }),
          ) as { owned: boolean; eligible: boolean }[]
        )[0];

      expect(await verify()).toEqual({ owned: true, eligible: true });
      await suppress(applicantId);
      expect(await verify()).toEqual({ owned: true, eligible: false });
    });
  });

  describe("export", () => {
    test("neither a Zvoove export attempt nor an Office export record can be created for a suppressed applicant (P0003)", async () => {
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);

      await expect(
        dbPool.query("insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer) values ($1, 'p-9')", [
          suppressed.applicantId,
        ]),
      ).rejects.toMatchObject({ code: "P0003" });
      await expect(
        dbPool.query("insert into public.applicant_export_history (applicant_id, export_version, generated_filename) values ($1, 1, 'x.zip')", [
          suppressed.applicantId,
        ]),
      ).rejects.toMatchObject({ code: "P0003" });
    });

    test("the real Zvoove export claim refuses a suppressed applicant even if it was already export-ready", async () => {
      const suppressed = await createImportedApplicant();

      await inRolledBackTransaction(async (tx) => {
        // Put the applicant into the state the export claim requires, then give it a suppression the
        // way a pre-existing suppression on an applicant that later submitted would look.
        await tx.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [suppressed.applicantId]);
        await tx.query(
          "insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'export_ready') on conflict (applicant_id) do update set status = 'export_ready'",
          [suppressed.applicantId],
        );
        await tx.query("insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_by) values ($1, $2)", [
          suppressed.applicantId,
          officeUserId,
        ]);

        await expect(
          tx.query("select * from public.zvoove_export_acquire_claim($1, 'Mannheim', $2, 'full')", [suppressed.applicantId, officeUserId]),
        ).rejects.toMatchObject({ code: "P0003" });
      });

      // The whole transaction was rolled back: no claim token, no attempt row.
      const { rows } = await dbPool.query("select export_claim_token from public.zvoove_links where applicant_id = $1", [
        suppressed.applicantId,
      ]);
      expect(rows[0].export_claim_token).toBeNull();
      const attempts = await dbPool.query("select 1 from public.applicant_zvoove_export_attempts where applicant_id = $1", [
        suppressed.applicantId,
      ]);
      expect(attempts.rows).toHaveLength(0);
    });

    test("the real Office export RPCs (single and batch) refuse a suppressed applicant even when it is export-ready", async () => {
      const suppressed = await createImportedApplicant();

      await inRolledBackTransaction(async (tx) => {
        await tx.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [suppressed.applicantId]);
        await tx.query(
          "insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'export_ready') on conflict (applicant_id) do update set status = 'export_ready'",
          [suppressed.applicantId],
        );
        await tx.query("insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_by) values ($1, $2)", [
          suppressed.applicantId,
          officeUserId,
        ]);

        await tx.query("savepoint single");
        await expect(
          tx.query("select * from public.office_record_applicant_export($1, $2, 'x.zip', 'Mannheim')", [suppressed.applicantId, officeUserId]),
        ).rejects.toMatchObject({ code: "P0003" });
        await tx.query("rollback to savepoint single");

        await tx.query("savepoint batch");
        await expect(
          tx.query("select * from public.office_record_batch_applicant_export($1::uuid[], $2, 'x.xlsx', 'Mannheim')", [
            [suppressed.applicantId],
            officeUserId,
          ]),
        ).rejects.toMatchObject({ code: "P0003" });
        await tx.query("rollback to savepoint batch");
      });
    });

    test("a normal applicant's export claim is unaffected", async () => {
      const normal = await createImportedApplicant();

      const claimed = await inRolledBackTransaction(async (tx) => {
        await tx.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [normal.applicantId]);
        await tx.query(
          "insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'export_ready') on conflict (applicant_id) do update set status = 'export_ready'",
          [normal.applicantId],
        );
        return tx.query("select * from public.zvoove_export_acquire_claim($1, 'Mannheim', $2, 'full')", [normal.applicantId, officeUserId]);
      });

      expect(claimed.rows).toHaveLength(1);
      expect(claimed.rows[0].applicant_id).toBe(normal.applicantId);
    });
  });

  describe("Office list", () => {
    test("a suppressed applicant is listed as 'dismissed' (nicht erforderlich) and flagged", async () => {
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);

      const data = expectRpcSuccess(
        await client.rpc("office_list_zvoove_invitations", {
          p_category: "dismissed",
          p_page: 1,
          p_page_size: 100,
          p_office_branch: "Mannheim",
        }),
      ) as { items: { inbound_candidate_id: string; category: string; onboarding_not_required: boolean }[] }[];

      const item = data[0].items.find((i) => i.inbound_candidate_id === suppressed.inboundId);
      expect(item).toMatchObject({ category: "dismissed", onboarding_not_required: true });
    });

    type ListData = { items: { inbound_candidate_id: string; onboarding_not_required: boolean }[]; total_count: number | string }[];

    function list(args: { view?: string | null; search?: string; page?: number; pageSize?: number; branch?: string }) {
      return client.rpc("office_list_zvoove_invitations", {
        p_search: args.search ?? null,
        p_page: args.page ?? 1,
        p_page_size: args.pageSize ?? 100,
        p_office_branch: args.branch ?? "Mannheim",
        // Omitted entirely when undefined: the parameter defaults to NULL (= all).
        ...(args.view === undefined ? {} : { p_onboarding_view: args.view }),
      });
    }

    /** A staged candidate dismissed as unnecessary (no applicant) — the second kind of "not required". */
    async function createDismissedCandidate() {
      counter += 1;
      const resourceId = `7${Date.now()}${counter}`;
      const inserted = await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, staged_reason, staged_at, discovery_source, discovery_continuity)
         values ($1, 100, 'awaiting_release', 'bootstrap', now(), 'candidate_list', 'bootstrap') returning id`,
        [resourceId],
      );
      const inboundId = inserted.rows[0].id as string;
      inboundIds.push(inboundId);
      expectRpcSuccess(
        await client.rpc("office_dismiss_zvoove_inbound_candidate", {
          p_inbound_candidate_id: inboundId,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
      );
      return { inboundId, resourceId };
    }

    /** A staged candidate still waiting for release — active, with a Status other than 'dismissed'. */
    async function createAwaitingCandidate() {
      counter += 1;
      const resourceId = `6${Date.now()}${counter}`;
      const inserted = await dbPool.query(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, zvoove_office_id, status, staged_reason, staged_at, discovery_source, discovery_continuity)
         values ($1, 100, 'awaiting_release', 'bootstrap', now(), 'candidate_list', 'bootstrap') returning id`,
        [resourceId],
      );
      inboundIds.push(inserted.rows[0].id as string);
      return { inboundId: inserted.rows[0].id as string, resourceId };
    }

    const ids = (data: ListData) => data[0].items.map((i) => i.inbound_candidate_id);

    test("Anzeige: Aktiv excludes both kinds of 'not required', Nicht erforderlich shows both, Alle shows everything", async () => {
      const active = await createImportedApplicant();
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);
      const dismissed = await createDismissedCandidate();
      const awaiting = await createAwaitingCandidate();
      const everyone = [active.inboundId, suppressed.inboundId, dismissed.inboundId, awaiting.inboundId];

      // Distinct search terms keep each assertion on this test's own rows.
      for (const [view, expected] of [
        ["active", [active.inboundId, awaiting.inboundId]],
        ["not_required", [suppressed.inboundId, dismissed.inboundId]],
        [null, everyone],
      ] as const) {
        const found: string[] = [];
        for (const row of [active, suppressed, dismissed, awaiting]) {
          found.push(...ids(expectRpcSuccess(await list({ view, search: row.resourceId })) as ListData));
        }
        expect(found.sort()).toEqual([...expected].sort());
      }

      // Omitting the argument is the same as NULL (= Alle).
      const omitted = ids(expectRpcSuccess(await list({ search: dismissed.resourceId })) as ListData);
      expect(omitted).toEqual([dismissed.inboundId]);
    });

    test("Anzeige combines with Status: dismissed category is the 'not required' set, other statuses are never 'not required'", async () => {
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);
      const dismissed = await createDismissedCandidate();
      const awaiting = await createAwaitingCandidate();

      const listWith = async (view: string | null, category: string | null, search: string) =>
        ids(
          expectRpcSuccess(
            await client.rpc("office_list_zvoove_invitations", {
              p_search: search,
              p_category: category,
              p_page: 1,
              p_page_size: 100,
              p_office_branch: "Mannheim",
              p_onboarding_view: view,
            }),
          ) as ListData,
        );

      // Status "Nicht erforderlich" (dismissed) × Anzeige.
      expect(await listWith("not_required", "dismissed", suppressed.resourceId)).toEqual([suppressed.inboundId]);
      expect(await listWith("not_required", "dismissed", dismissed.resourceId)).toEqual([dismissed.inboundId]);
      expect(await listWith("active", "dismissed", suppressed.resourceId)).toEqual([]);
      expect(await listWith("active", "dismissed", dismissed.resourceId)).toEqual([]);
      expect(await listWith(null, "dismissed", dismissed.resourceId)).toEqual([dismissed.inboundId]);

      // Another Status never intersects the "not required" set.
      expect(await listWith("not_required", "awaiting_release", awaiting.resourceId)).toEqual([]);
      expect(await listWith("active", "awaiting_release", awaiting.resourceId)).toEqual([awaiting.inboundId]);
      expect(await listWith("not_required", "awaiting_release", dismissed.resourceId)).toEqual([]);
    });

    test("Anzeige: search by Personalnummer, email and name never bypasses the view", async () => {
      const active = await createImportedApplicant();
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);

      for (const search of [suppressed.resourceId, suppressed.email, "Testperson"]) {
        expect(ids(expectRpcSuccess(await list({ view: "active", search })) as ListData)).not.toContain(suppressed.inboundId);
        expect(ids(expectRpcSuccess(await list({ view: "not_required", search })) as ListData)).not.toContain(active.inboundId);
      }
      expect(ids(expectRpcSuccess(await list({ view: "not_required", search: suppressed.email })) as ListData)).toEqual([
        suppressed.inboundId,
      ]);
      expect(ids(expectRpcSuccess(await list({ view: "active", search: active.email })) as ListData)).toEqual([active.inboundId]);
      const all = ids(expectRpcSuccess(await list({ view: null, search: "Testperson" })) as ListData);
      expect(all).toEqual(expect.arrayContaining([active.inboundId, suppressed.inboundId]));
    });

    test("Anzeige: filtering happens before counting and pagination, for both kinds", async () => {
      await createImportedApplicant();
      await createImportedApplicant();
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);
      await createDismissedCandidate();
      const search = "Testperson";

      const totalOf = async (view: string | null, term = search) =>
        Number((expectRpcSuccess(await list({ view, search: term })) as ListData)[0].total_count);

      const activeTotal = await totalOf("active");
      expect(activeTotal).toBeGreaterThanOrEqual(2);
      expect(await totalOf("active") + (await totalOf("not_required"))).toBe(await totalOf(null));

      // Page size 1 over the active view: every page is full, none contains a
      // "not required" row, and the filtered count is the same on every page.
      const seen: string[] = [];
      for (let page = 1; page <= Math.min(activeTotal, 5); page += 1) {
        const data = expectRpcSuccess(await list({ view: "active", search, page, pageSize: 1 })) as ListData;
        expect(data[0].items).toHaveLength(1);
        expect(Number(data[0].total_count)).toBe(activeTotal);
        expect(data[0].items[0].onboarding_not_required).toBe(false);
        seen.push(data[0].items[0].inbound_candidate_id);
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).not.toContain(suppressed.inboundId);

      const beyond = expectRpcSuccess(await list({ view: "active", search, page: activeTotal + 1, pageSize: 1 })) as ListData;
      expect(beyond[0].items).toEqual([]);
      expect(Number(beyond[0].total_count)).toBe(activeTotal);

      // The "not required" set pages the same way, including dismissed candidates (no applicant, no name).
      const notRequiredAll = (expectRpcSuccess(await list({ view: "not_required", pageSize: 100 })) as ListData)[0];
      expect(Number(notRequiredAll.total_count)).toBe(notRequiredAll.items.length);
      const firstOfTwo = expectRpcSuccess(await list({ view: "not_required", page: 1, pageSize: 1 })) as ListData;
      expect(firstOfTwo[0].items).toHaveLength(1);
      expect(Number(firstOfTwo[0].total_count)).toBe(notRequiredAll.items.length);
    });

    test("Anzeige: branch scoping is unchanged, bad values are rejected, and listing mutates nothing", async () => {
      const suppressed = await createImportedApplicant();
      await suppress(suppressed.applicantId);
      const dismissed = await createDismissedCandidate();

      for (const row of [suppressed, dismissed]) {
        const other = expectRpcSuccess(await list({ view: "not_required", search: row.resourceId, branch: "Hannover" })) as ListData;
        expect(other[0].items).toEqual([]);
        expect(Number(other[0].total_count)).toBe(0);
      }

      expectRpcError(await list({ view: "bogus" }), "P0004");

      const snapBefore = await snapshot(suppressed.applicantId);
      const rowsBefore = await dbPool.query("select id, status, dismissed_at from public.zvoove_inbound_candidates where id = $1", [dismissed.inboundId]);
      for (const view of ["active", "not_required", null]) {
        await list({ view, search: suppressed.resourceId });
        await list({ view, search: dismissed.resourceId });
      }
      expect(await snapshot(suppressed.applicantId)).toEqual(snapBefore);
      const rowsAfter = await dbPool.query("select id, status, dismissed_at from public.zvoove_inbound_candidates where id = $1", [dismissed.inboundId]);
      expect(rowsAfter.rows).toEqual(rowsBefore.rows);
    });
  });
});
