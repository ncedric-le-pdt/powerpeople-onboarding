import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Automatic reminder schedule v2 (supabase/migrations/20261128100000_automatic_reminder_schedule_v2.sql):
//   Reminder 1 ('standard')             submitted_at + 1 day, all missing documents
//   Reminder 2 ('infection_protection') sent_at of the successful Reminder 1 + 5 days, Infektionsschutz only
//   nothing after Reminder 2; applicants from before the cut-over are on the old regime.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const INFECTION = "infection_protection_instruction";
const LONG_AGO = "2000-01-01T00:00:00Z";

type Category = "standard" | "infection_protection";

describe.skipIf(!hasIsolatedTestEnvironment)("automatic reminder schedule v2", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await dbPool.end();
  });

  /** A submitted applicant whose submission lies `submittedAgo` in the past (a Postgres interval string). */
  async function submitted(submittedAgo: string, status: "submitted" | "in_progress" = "submitted") {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    if (status === "submitted") {
      await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - $2::interval where id = $1", [applicantId, submittedAgo]);
    } else {
      await dbPool.query("update public.applicants set first_activity_at = now() - $2::interval where id = $1", [applicantId, submittedAgo]);
    }
    return { applicantId, email };
  }

  async function candidates(category: Category, effectiveFrom: string | null = LONG_AGO) {
    const args: Record<string, unknown> = { p_category: category };
    if (effectiveFrom !== null) args.p_effective_from = effectiveFrom;
    return (expectRpcSuccess(await client.rpc("internal_list_automatic_reminder_candidates", args)) as { applicant_id: string }[]).map((r) => r.applicant_id);
  }

  async function claim(applicantId: string, category: Category, email = "x@example.invalid", types?: string[]) {
    const rows = expectRpcSuccess(
      await client.rpc("claim_automatic_document_reminder", {
        p_applicant_id: applicantId,
        p_category: category,
        p_recipient_email: email,
        p_missing_document_types: types ?? [category === "infection_protection" ? INFECTION : "residence_permit"],
      }),
    ) as { reminder_id: string }[];
    return rows[0]?.reminder_id ?? null;
  }

  async function finalize(reminderId: string, category: Category, status: "sent" | "failed") {
    expectRpcSuccess(
      await client.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: reminderId,
        p_expected_category: category,
        p_status: status,
        p_recovery_token_id: null,
      }),
    );
  }

  /** Inserts an automatic reminder row directly (history setup), e.g. a legacy row or a Reminder 1 sent at a chosen time. */
  async function insertReminder(applicantId: string, category: Category, status: "claimed" | "sent" | "failed", version: 1 | 2, sentAgo: string | null = null) {
    await dbPool.query(
      `insert into public.applicant_document_reminders
         (applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types, schedule_version, sent_at)
       values ($1, null, 'automatic_reminder', $2, $3, 'x@example.invalid', array['residence_permit'], $4,
               case when $5::text is null then null else now() - $5::interval end)`,
      [applicantId, category, status, version, sentAgo],
    );
  }

  async function automaticRows(applicantId: string) {
    const { rows } = await dbPool.query(
      "select reminder_category, status, schedule_version from public.applicant_document_reminders where applicant_id = $1 and reminder_type = 'automatic_reminder' order by created_at",
      [applicantId],
    );
    return rows as { reminder_category: string; status: string; schedule_version: number }[];
  }

  describe("Reminder 1: one day after the actual submission", () => {
    test("not due before 24 hours, due after", async () => {
      const early = await submitted("23 hours 59 minutes");
      const due = await submitted("24 hours 1 minute");
      const ids = await candidates("standard");
      expect(ids).not.toContain(early.applicantId);
      expect(ids).toContain(due.applicantId);
    });

    test("the clock is submitted_at, not first_activity_at: an old in-progress applicant is never a candidate", async () => {
      const inProgress = await submitted("10 days", "in_progress");
      expect(await candidates("standard")).not.toContain(inProgress.applicantId);
      expect(await candidates("infection_protection")).not.toContain(inProgress.applicantId);
    });

    test("an applicant who has submitted but whose first_activity_at is old is judged on submitted_at only", async () => {
      const { applicantId } = await submitted("2 hours");
      await dbPool.query("update public.applicants set first_activity_at = now() - interval '30 days' where id = $1", [applicantId]);
      expect(await candidates("standard")).not.toContain(applicantId);
    });

    test("a step that was never sent lapses 14 days after it became due", async () => {
      const stillOpen = await submitted("14 days 23 hours");
      const lapsed = await submitted("15 days 2 hours");
      const ids = await candidates("standard");
      expect(ids).toContain(stillOpen.applicantId);
      expect(ids).not.toContain(lapsed.applicantId);
    });

    test("is not offered for Reminder 2 until Reminder 1 was sent", async () => {
      const { applicantId } = await submitted("30 hours");
      expect(await candidates("infection_protection")).not.toContain(applicantId);
    });

    test("an Office request (manual) neither blocks nor counts as Reminder 1", async () => {
      const { applicantId } = await submitted("30 hours");
      await dbPool.query(
        `insert into public.applicant_document_reminders (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
         values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid', array['school_certificate'], now())`,
        [applicantId],
      );
      expect(await candidates("standard")).toContain(applicantId);
      expect(await candidates("infection_protection")).not.toContain(applicantId);
    });

    test("claim, send and record: one claim per applicant; a failed attempt is retried; a sent one never repeats", async () => {
      const { applicantId } = await submitted("30 hours");
      const first = await claim(applicantId, "standard");
      expect(first).toBeTruthy();
      expect(await claim(applicantId, "standard")).toBeNull();
      expect(await candidates("standard")).not.toContain(applicantId);

      await finalize(first!, "standard", "failed");
      expect(await candidates("standard")).toContain(applicantId);

      const retry = await claim(applicantId, "standard");
      expect(retry).toBeTruthy();
      await finalize(retry!, "standard", "sent");
      expect(await candidates("standard")).not.toContain(applicantId);
      expect(await claim(applicantId, "standard")).toBeNull();
      expect(await automaticRows(applicantId)).toEqual([
        { reminder_category: "standard", status: "failed", schedule_version: 2 },
        { reminder_category: "standard", status: "sent", schedule_version: 2 },
      ]);
    });

    test("parallel claims record exactly one reminder (concurrency protection)", async () => {
      const { applicantId } = await submitted("30 hours");
      const results = await Promise.all(Array.from({ length: 8 }, () => claim(applicantId, "standard")));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await automaticRows(applicantId)).filter((r) => r.status === "claimed")).toHaveLength(1);
    });

    test("a stale claim (crashed run) is reaped and can be retried", async () => {
      const { applicantId } = await submitted("30 hours");
      const first = await claim(applicantId, "standard");
      expect(first).toBeTruthy();
      await dbPool.query("update public.applicant_document_reminders set created_at = now() - interval '31 minutes' where id = $1", [first]);
      expect(await claim(applicantId, "standard")).toBeTruthy();
    });
  });

  describe("cut-over: applicants from before the new schedule", () => {
    test("with the stored effective date (5 days before the migration ran) recent submitters are covered, earlier ones are not", async () => {
      const recent = await submitted("30 hours");
      const earlier = await submitted("10 days");
      const ids = await candidates("standard", null);
      expect(ids).toContain(recent.applicantId);
      expect(ids).not.toContain(earlier.applicantId);
    });

    test("only submissions at or after the effective date enter the schedule", async () => {
      const { applicantId } = await submitted("30 hours");
      const { rows } = await dbPool.query("select submitted_at from public.applicants where id = $1", [applicantId]);
      const submittedAt = (rows[0].submitted_at as Date).getTime();
      expect(await candidates("standard", new Date(submittedAt - 3_600_000).toISOString())).toContain(applicantId);
      expect(await candidates("standard", new Date(submittedAt + 3_600_000).toISOString())).not.toContain(applicantId);
    });

    test("an old-schedule standard reminder (version 1) blocks Reminder 1 and never starts the new sequence", async () => {
      const { applicantId } = await submitted("30 hours");
      await insertReminder(applicantId, "standard", "sent", 1, "6 days");
      expect(await candidates("standard")).not.toContain(applicantId);
      expect(await claim(applicantId, "standard")).toBeNull();
      // a version 1 'sent' standard row is not the anchor of Reminder 2
      expect(await candidates("infection_protection")).not.toContain(applicantId);
      expect(await claim(applicantId, "infection_protection")).toBeNull();
    });

    test("an old-schedule infection_protection reminder blocks Reminder 2", async () => {
      const { applicantId } = await submitted("30 hours");
      await insertReminder(applicantId, "standard", "sent", 2, "6 days");
      await insertReminder(applicantId, "infection_protection", "sent", 1, "5 days");
      expect(await candidates("infection_protection")).not.toContain(applicantId);
      expect(await claim(applicantId, "infection_protection")).toBeNull();
    });

    test("existing rows keep schedule_version 1; new claims are version 2", async () => {
      const { applicantId } = await submitted("30 hours");
      await insertReminder(applicantId, "infection_protection", "failed", 1);
      const id = await claim(applicantId, "standard");
      const { rows } = await dbPool.query("select schedule_version from public.applicant_document_reminders where id = $1", [id]);
      expect(rows[0].schedule_version).toBe(2);
    });
  });

  describe("Reminder 2: five days after the successful Reminder 1, Infektionsschutz only", () => {
    async function withFirstReminder(sentAgo: string, status: "sent" | "claimed" | "failed" = "sent") {
      const applicant = await submitted("40 days");
      await insertReminder(applicant.applicantId, "standard", status, 2, status === "sent" ? sentAgo : null);
      return applicant;
    }

    test("anchored on the actual send time of Reminder 1: not due before 5 days, due after", async () => {
      const early = await withFirstReminder("4 days 23 hours");
      const due = await withFirstReminder("5 days 1 minute");
      const ids = await candidates("infection_protection");
      expect(ids).not.toContain(early.applicantId);
      expect(ids).toContain(due.applicantId);
    });

    test("the submission time does not matter, only when Reminder 1 actually went out", async () => {
      const { applicantId } = await submitted("20 days");
      await insertReminder(applicantId, "standard", "sent", 2, "1 day");
      expect(await candidates("infection_protection")).not.toContain(applicantId);
    });

    test("an unsent (claimed or failed) Reminder 1 is no anchor", async () => {
      const claimed = await withFirstReminder("6 days", "claimed");
      const failed = await withFirstReminder("6 days", "failed");
      const ids = await candidates("infection_protection");
      expect(ids).not.toContain(claimed.applicantId);
      expect(ids).not.toContain(failed.applicantId);
      expect(await claim(claimed.applicantId, "infection_protection")).toBeNull();
      expect(await claim(failed.applicantId, "infection_protection")).toBeNull();
    });

    test("lapses silently after the 14 day retry window", async () => {
      const lapsed = await withFirstReminder("19 days 2 hours");
      expect(await candidates("infection_protection")).not.toContain(lapsed.applicantId);
    });

    test("claim: one per applicant, retry after failure, never again after sent", async () => {
      const { applicantId } = await withFirstReminder("6 days");
      const first = await claim(applicantId, "infection_protection");
      expect(first).toBeTruthy();
      expect(await claim(applicantId, "infection_protection")).toBeNull();
      await finalize(first!, "infection_protection", "failed");
      expect(await candidates("infection_protection")).toContain(applicantId);
      const retry = await claim(applicantId, "infection_protection");
      await finalize(retry!, "infection_protection", "sent");
      expect(await claim(applicantId, "infection_protection")).toBeNull();
    });

    test("after Reminder 2 no further automatic missing-document reminder can be listed or claimed", async () => {
      const { applicantId } = await withFirstReminder("6 days");
      const second = await claim(applicantId, "infection_protection");
      await finalize(second!, "infection_protection", "sent");

      expect(await candidates("standard")).not.toContain(applicantId);
      expect(await candidates("infection_protection")).not.toContain(applicantId);
      expect(await claim(applicantId, "standard")).toBeNull();
      expect(await claim(applicantId, "infection_protection")).toBeNull();
      expectRpcError(await client.rpc("internal_list_automatic_reminder_candidates", { p_category: "third_reminder" }), "P0004");
      expect((await automaticRows(applicantId)).map((r) => r.reminder_category).sort()).toEqual(["infection_protection", "standard"]);
    });

    test("a sequence whose Reminder 2 is unnecessary simply ends: no row is ever created for it", async () => {
      const { applicantId } = await withFirstReminder("6 days");
      // the application skips the claim when the Infektionsschutz document is complete; the database offers nothing else
      expect((await automaticRows(applicantId)).map((r) => r.reminder_category)).toEqual(["standard"]);
      expect(await candidates("standard")).not.toContain(applicantId);
    });
  });

  describe("a stale claim recovers (20261129090000): bounded, one live row per step", () => {
    const agedClaim = (id: string, interval: string) =>
      dbPool.query("update public.applicant_document_reminders set created_at = now() - $2::interval where id = $1", [id, interval]);

    test("a claim younger than the staleness threshold still blocks a second run; a stale one makes the applicant a candidate again", async () => {
      const { applicantId } = await submitted("30 hours");
      const claimed = await claim(applicantId, "standard");
      expect(claimed).toBeTruthy();
      expect(await candidates("standard")).not.toContain(applicantId);

      await agedClaim(claimed!, "29 minutes");
      expect(await candidates("standard")).not.toContain(applicantId);

      await agedClaim(claimed!, "31 minutes");
      expect(await candidates("standard")).toContain(applicantId);
    });

    test("the next claim reaps the stale row to 'failed' and takes exactly one fresh claim (no second live row)", async () => {
      const { applicantId } = await submitted("30 hours");
      const first = await claim(applicantId, "standard");
      await agedClaim(first!, "3 hours");

      const second = await claim(applicantId, "standard");
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      expect(await automaticRows(applicantId)).toEqual([
        { reminder_category: "standard", status: "failed", schedule_version: 2 },
        { reminder_category: "standard", status: "claimed", schedule_version: 2 },
      ]);
      expect(await candidates("standard")).not.toContain(applicantId); // the fresh claim blocks again
    });

    test("parallel runs after a stale claim record exactly one fresh claim", async () => {
      const { applicantId } = await submitted("30 hours");
      const first = await claim(applicantId, "standard");
      await agedClaim(first!, "3 hours");
      const results = await Promise.all(Array.from({ length: 6 }, () => claim(applicantId, "standard")));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await automaticRows(applicantId)).filter((r) => r.status === "claimed")).toHaveLength(1);
    });

    test("a sent reminder still blocks forever, however old", async () => {
      const { applicantId } = await submitted("30 hours");
      const first = await claim(applicantId, "standard");
      await finalize(first!, "standard", "sent");
      await agedClaim(first!, "30 days");
      expect(await candidates("standard")).not.toContain(applicantId);
      expect(await claim(applicantId, "standard")).toBeNull();
    });

    test("Reminder 2 recovers the same way, without touching the sent Reminder 1", async () => {
      const applicant = await submitted("40 days");
      await insertReminder(applicant.applicantId, "standard", "sent", 2, "6 days");
      const first = await claim(applicant.applicantId, "infection_protection");
      expect(first).toBeTruthy();
      expect(await candidates("infection_protection")).not.toContain(applicant.applicantId);

      await agedClaim(first!, "3 hours");
      expect(await candidates("infection_protection")).toContain(applicant.applicantId);
      expect(await claim(applicant.applicantId, "infection_protection")).toBeTruthy();
      const rows = (await automaticRows(applicant.applicantId)).map((r) => `${r.reminder_category}:${r.status}:${r.schedule_version}`).sort();
      expect(rows).toEqual(["infection_protection:claimed:2", "infection_protection:failed:2", "standard:sent:2"]);
    });

    test("a stale claim of a suppressed applicant does not make it a candidate", async () => {
      const { applicantId } = await submitted("30 hours");
      const first = await claim(applicantId, "standard");
      await agedClaim(first!, "3 hours");
      await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [applicantId]);
      expect(await candidates("standard")).not.toContain(applicantId);
    });
  });

  describe("suppression and unrelated reminder systems", () => {
    test("suppressed applicants (Nicht erforderlich) get neither reminder, and no claim", async () => {
      const first = await submitted("30 hours");
      await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [first.applicantId]);
      expect(await candidates("standard")).not.toContain(first.applicantId);
      expect(await claim(first.applicantId, "standard")).toBeNull();

      const second = await submitted("40 days");
      await insertReminder(second.applicantId, "standard", "sent", 2, "6 days");
      await dbPool.query("insert into public.applicant_onboarding_suppressions (applicant_id) values ($1)", [second.applicantId]);
      expect(await candidates("infection_protection")).not.toContain(second.applicantId);
      expect(await claim(second.applicantId, "infection_protection")).toBeNull();
    });

    test("an Office missing-documents request (manual) neither blocks Reminder 1 nor is counted as one", async () => {
      const { applicantId } = await submitted("30 hours");
      await dbPool.query(
        `insert into public.applicant_document_reminders (applicant_id, reminder_type, status, recipient_email, missing_document_types, sent_at)
         values ($1, 'office_missing_documents_request', 'sent', 'x@example.invalid', array['school_certificate'], now())`,
        [applicantId],
      );
      expect(await claim(applicantId, "standard")).toBeTruthy();
      expect(await automaticRows(applicantId)).toEqual([{ reminder_category: "standard", status: "claimed", schedule_version: 2 }]);
    });

    test("the candidate function stays service-role only", async () => {
      const { rows } = await dbPool.query(
        `select has_function_privilege('anon', 'public.internal_list_automatic_reminder_candidates(text, timestamptz)', 'execute') as anon_fn,
                has_function_privilege('authenticated', 'public.internal_list_automatic_reminder_candidates(text, timestamptz)', 'execute') as auth_fn,
                has_function_privilege('service_role', 'public.internal_list_automatic_reminder_candidates(text, timestamptz)', 'execute') as svc_fn,
                has_table_privilege('authenticated', 'public.automatic_reminder_schedule', 'select') as auth_table`,
      );
      expect(rows[0]).toEqual({ anon_fn: false, auth_fn: false, svc_fn: true, auth_table: false });
    });
  });
});
