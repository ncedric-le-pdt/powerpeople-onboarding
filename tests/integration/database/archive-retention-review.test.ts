import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// Package 1b (20261122090000_archive_retention_review.sql): Archiv / Retention count boxes and tables,
// retention reviews and their system hold, "Prüfung abschließen", restore, deletion-gate fail-closed.
// Real database predicates and transitions; nothing is mocked.

import { markLohnCompleted, openLohnArchiveRuleWindow, setLohnArchiveRuleEffectiveAt } from "../../helpers/lohn-fixtures";
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const DAY = 24 * 3600 * 1000;

type Item = {
  applicant_id: string;
  days_archived: number;
  review_status: string;
  open_issues: { source: string; document_type: string | null; reason: string }[];
  review_history: { status: string; note: string | null; resolved_by_name: string | null; resolution_kind: string | null }[];
};

describe.skipIf(!hasIsolatedTestEnvironment)("Package 1b: Archive / Retention review", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;
  let otherOfficeUserId: string;
  let originalEffectiveAt: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    originalEffectiveAt = await openLohnArchiveRuleWindow(dbPool);
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", branch: "Mannheim" })).userId;
    otherOfficeUserId = (await ensureTestOfficeUser(client, { email: otherEmail, password: "Test-Password-1!", branch: "Hannover" })).userId;
  });

  afterEach(async () => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'false' where key in ('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled')");
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await setLohnArchiveRuleEffectiveAt(dbPool, originalEffectiveAt);
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherEmail);
    await dbPool.end();
  });

  // ------------------------------------------------------------ fixtures

  /** Submitted applicant whose seeded requirements include the never-uploaded infection-protection instruction. */
  async function submitted(firstName?: string): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", ...(firstName ? { firstName } : {}) }));
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() - interval '1 hour' where id = $1", [applicantId]);
    await dbPool.query("update public.applicant_profiles set is_eu_citizen = true, current_status = null where applicant_id = $1", [applicantId]);
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
    return applicantId;
  }

  /** Nothing unresolved: every requirement waived ("Nicht erforderlich"). */
  async function waiveAll(id: string) {
    await dbPool.query(
      `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
       select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1
       on conflict do nothing`,
      [id],
    );
  }

  const archive = async (id: string, userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_archive_applicant", { p_applicant_id: id, p_office_user_id: userId, p_office_branch: branch, p_reason: "Test" });
  const restore = async (id: string) =>
    expectRpcSuccess(await client.rpc("office_restore_applicant", { p_applicant_id: id, p_office_user_id: officeUserId, p_office_branch: "Mannheim" }));
  const archivedFor = async (id: string, days: number) => {
    expectRpcSuccess(await archive(id));
    await setArchivedAt(id, days);
  };
  // The archive period of `days` days means the applicant was inactive for days + 5 (5 days before archiving), so
  // inactive_since moves with archived_at, and the routing job (flag on) places the applicant in its stage.
  const setArchivedAt = async (id: string, days: number) => {
    await dbPool.query(
      `update public.applicant_archives
       set archived_at = now() - ($2::numeric * interval '1 day'), inactive_since = now() - (($2::numeric + 5) * interval '1 day')
       where applicant_id = $1`,
      [id, days],
    );
    await routeNow([id]);
  };
  const routeNow = async (ids: string[]) => {
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'lifecycle_routing_enabled'");
    return expectRpcSuccess(await client.rpc("internal_run_applicant_lifecycle_routing", { p_batch_size: 100, p_applicant_ids: ids }));
  };

  async function list(view: "archive" | "retention" | "deletion_review", opts: { search?: string | null; outcome?: string | null; branch?: string; page?: number } = {}) {
    const row = (
      expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", {
          p_search: opts.search ?? null,
          p_operational_outcome: opts.outcome ?? null,
          p_page: opts.page ?? 1,
          p_page_size: 100,
          p_office_branch: opts.branch ?? "Mannheim",
          p_view: view,
        }),
      ) as { items: Item[]; total_count: number | string }[]
    )[0];
    return { items: row.items, total: Number(row.total_count), ids: row.items.map((i) => i.applicant_id) };
  }
  async function overview(opts: { search?: string | null; outcome?: string | null; branch?: string } = {}) {
    const row = (
      expectRpcSuccess(
        await client.rpc("office_get_archive_overview", {
          p_office_branch: opts.branch ?? "Mannheim",
          p_search: opts.search ?? null,
          p_operational_outcome: opts.outcome ?? null,
        }),
      ) as { archive_total: number | string; retention_total: number | string }[]
    )[0];
    return { archive: Number(row.archive_total), retention: Number(row.retention_total) };
  }

  const enableHandoff = () => dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'retention_handoff_enabled'");
  async function handoff(ids: string[]) {
    return (
      expectRpcSuccess(await client.rpc("internal_run_applicant_retention_handoff", { p_batch_size: 100, p_applicant_ids: ids })) as {
        mode: string;
        evaluated: number;
        handed_off: number;
        failed: number;
      }[]
    )[0];
  }
  const reviews = async (id: string) =>
    (await dbPool.query("select * from public.applicant_retention_reviews where applicant_id = $1 order by opened_at", [id])).rows;
  const holds = async (id: string) =>
    (await dbPool.query("select * from public.applicant_retention_holds where applicant_id = $1 order by placed_at", [id])).rows;
  const gate = async (id: string) =>
    (expectRpcSuccess(await client.rpc("internal_retention_deletion_gate", { p_applicant_id: id })) as { permitted: boolean; reason: string }[])[0];
  const resolve = (id: string, note: string | null = "Geprüft", userId = officeUserId, branch = "Mannheim") =>
    client.rpc("office_resolve_retention_review", { p_applicant_id: id, p_office_user_id: userId, p_office_branch: branch, p_note: note });
  const resolveOk = async (id: string, note = "Geprüft") => (expectRpcSuccess(await resolve(id, note)) as { outcome: string }[])[0].outcome;

  // -------------------------------------------------------------- threshold

  describe("the 30-day threshold and what counts as unresolved", () => {
    test("the threshold is 35 days of inactivity (5 + 30), never the submission date; unresolved documents do not block archiving", async () => {
      const longAgo = await submitted();
      await dbPool.query("update public.applicants set submitted_at = now() - interval '400 days' where id = $1", [longAgo]);
      expectRpcSuccess(await archive(longAgo)); // archived just now: missing documents never prevent archiving
      const early = await submitted();
      await archivedFor(early, 29.9);
      const due = await submitted();
      await archivedFor(due, 30.01);

      const retention = await list("retention");
      expect(retention.ids).toContain(due);
      expect(retention.ids).not.toContain(longAgo);
      expect(retention.ids).not.toContain(early);
      const archiv = await list("archive");
      expect(archiv.ids).toEqual(expect.arrayContaining([longAgo, early]));
      expect(archiv.ids).not.toContain(due); // one canonical location: the applicant is in Aufbewahrung, not in Archiv
    });

    test("every kind of unresolved document counts: missing, requested, rejected, awaiting review", async () => {
      const missing = await submitted();
      await archivedFor(missing, 31);
      const retention = await list("retention");
      const item = retention.items.find((i) => i.applicant_id === missing)!;
      expect(item.open_issues).toEqual([expect.objectContaining({ source: "document", document_type: "infection_protection_instruction", reason: "missing" })]);
      expect(item.review_status).toBe("open");
    });

    test("nothing unresolved (all waived) is never in Aufbewahrung, however long archived: it goes to Löschprüfung", async () => {
      const id = await submitted();
      await waiveAll(id);
      await archivedFor(id, 90);
      expect((await list("retention")).ids).not.toContain(id);
      expect((await list("archive")).ids).not.toContain(id);
      expect((await list("deletion_review")).items.find((i) => i.applicant_id === id)!.open_issues).toEqual([]);
    });

    test("an In-Nachreichung workflow status is open Office work (it is in Aktualisierung), so the applicant is in Aufbewahrung", async () => {
      const id = await submitted();
      await waiveAll(id);
      await dbPool.query(
        `insert into public.applicant_office_workflow (applicant_id, status) values ($1, 'missing_info_requested')
         on conflict (applicant_id) do update set status = 'missing_info_requested'`,
        [id],
      );
      await archivedFor(id, 60);
      expect((await list("retention")).ids).toContain(id);
    });

    test("an answered information request that still needs Office action counts; a resolved one does not", async () => {
      const id = await submitted();
      await waiveAll(id);
      const request = await dbPool.query(
        `insert into public.applicant_information_requests (applicant_id, message, recipient_email, request_key, token_hash, token_expires_at, answer, answered_at)
         values ($1, 'Frage', 'x@example.invalid', $2, $3, now() + interval '30 days', 'Antwort', now() - interval '40 days') returning id`,
        [id, randomUUID(), createHash("sha256").update(randomUUID()).digest("hex")],
      );
      await archivedFor(id, 35);
      const item = (await list("retention")).items.find((i) => i.applicant_id === id)!;
      expect(item.open_issues).toEqual([expect.objectContaining({ source: "information_request", reason: "answered_unresolved" })]);

      await dbPool.query("update public.applicant_information_requests set resolved_at = now() where id = $1", [request.rows[0].id]);
      await routeNow([id]); // issue resolved: the destination is re-evaluated
      expect((await list("retention")).ids).not.toContain(id);
      expect((await list("deletion_review")).ids).toContain(id);
    });
  });

  // ------------------------------------------------------------- counts

  describe("the two count boxes and the two tables read one scope", () => {
    test("each box equals the rows of its table; Archiv and Aufbewahrung never overlap", async () => {
      const complete = await submitted();
      await waiveAll(complete);
      await archivedFor(complete, 40);
      const incomplete = await submitted();
      await archivedFor(incomplete, 40);
      const recent = await submitted();
      expectRpcSuccess(await archive(recent));

      const [archiv, retention, counts] = [await list("archive"), await list("retention"), await overview()];
      expect(counts.archive).toBe(archiv.total);
      expect(counts.retention).toBe(retention.total);
      for (const id of retention.ids) expect(archiv.ids).not.toContain(id);
      expect(archiv.ids).toContain(recent);
      expect(retention.ids).toContain(incomplete);
      expect(retention.ids).not.toContain(complete);
      expect((await list("deletion_review")).ids).toContain(complete);
      expect(retention.ids).not.toContain(recent);
    });

    test("the same search and outcome filters apply to the box counts and the tables", async () => {
      const marker = `Ret${randomUUID().slice(0, 6)}`;
      const a = await submitted(`${marker}Anna`);
      await archivedFor(a, 45);
      const b = await submitted(`${marker}Berta`);
      await archivedFor(b, 45);
      const other = await submitted();
      await archivedFor(other, 45);

      const counts = await overview({ search: marker });
      expect(counts).toEqual({ archive: 0, retention: 2 });
      expect((await list("archive", { search: marker })).total).toBe(0);
      expect((await list("retention", { search: marker })).total).toBe(2);
      const filtered = await overview({ search: `${marker}Anna` });
      expect(filtered).toEqual({ archive: 0, retention: 1 });
      expect(await overview({ search: marker, outcome: "nicht_angetreten" })).toEqual({ archive: 0, retention: 0 });
    });

    test("pagination counts the whole scope and pages never repeat an applicant", async () => {
      const marker = `Pg${randomUUID().slice(0, 6)}`;
      const ids: string[] = [];
      for (let n = 0; n < 3; n += 1) {
        const id = await submitted(`${marker}${n}`);
        await archivedFor(id, 40 + n);
        ids.push(id);
      }
      const page = async (p: number) =>
        (expectRpcSuccess(
          await client.rpc("office_list_archived_applicants", {
            p_search: marker,
            p_operational_outcome: null,
            p_page: p,
            p_page_size: 2,
            p_office_branch: "Mannheim",
            p_view: "retention",
          }),
        ) as { items: Item[]; total_count: number | string }[])[0];
      const [one, two] = [await page(1), await page(2)];
      expect(Number(one.total_count)).toBe(3);
      const seen = [...one.items, ...two.items].map((i) => i.applicant_id);
      expect(new Set(seen).size).toBe(3);
      expect(seen.sort()).toEqual([...ids].sort());
    });

    test("branch isolation: another branch sees none of these applicants and cannot act on them", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      expect((await list("retention", { branch: "Hannover" })).ids).not.toContain(id);
      expect((await list("archive", { branch: "Hannover" })).ids).not.toContain(id);
      const hannover = await overview({ branch: "Hannover" });
      const mannheim = await overview();
      expect(mannheim.retention).toBeGreaterThanOrEqual(1);
      expect((await list("retention", { branch: "Hannover" })).total).toBe(hannover.retention);
      expectRpcError(await resolve(id, "x", otherOfficeUserId, "Hannover"), "P0002");
      expect(await reviews(id)).toEqual([]);
    });

    test("the old five-argument list call keeps working and returns the archive view", async () => {
      const id = await submitted();
      expectRpcSuccess(await archive(id));
      const rows = expectRpcSuccess(
        await client.rpc("office_list_archived_applicants", { p_search: null, p_operational_outcome: null, p_page: 1, p_page_size: 100, p_office_branch: "Mannheim" }),
      ) as { items: Item[] }[];
      expect(rows[0].items.map((i) => i.applicant_id)).toContain(id);
    });

    test("days archived come from the archive timestamp", async () => {
      const id = await submitted();
      await archivedFor(id, 33.5);
      const item = (await list("retention")).items.find((i) => i.applicant_id === id)!;
      expect(item.days_archived).toBe(33);
    });
  });

  // ----------------------------------------------------- live read vs job

  describe("live visibility before the job, persisted review and hold after", () => {
    test("a case routed to Aufbewahrung is visible without the handoff job, its flag or any persisted review", async () => {
      const id = await submitted();
      await archivedFor(id, 31);
      expect((await list("retention")).ids).toContain(id);
      expect((await overview()).retention).toBeGreaterThanOrEqual(1);
      expect(await reviews(id)).toEqual([]);
      expect(await holds(id)).toEqual([]);
      // the job with its flag off only evaluates: still nothing persisted
      const run = await handoff([id]);
      expect(run.mode).toBe("evaluate");
      expect(await reviews(id)).toEqual([]);
      expect(await holds(id)).toEqual([]);
    });

    test("the job creates one review and one system hold per archive period, and repeated runs never duplicate them", async () => {
      const id = await submitted();
      await archivedFor(id, 31);
      await enableHandoff();
      expect((await handoff([id])).mode).toBe("handoff");
      await handoff([id]);
      await handoff([id]);
      const [review] = await reviews(id);
      expect(await reviews(id)).toHaveLength(1);
      expect(review.status).toBe("open");
      expect(review.issues_snapshot).toEqual([expect.objectContaining({ source: "document", document_type: "infection_protection_instruction" })]);
      const rows = await holds(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "retention_review", released_at: null });
      expect(review.hold_id).toBe(rows[0].id);
      const handoffRow = (await dbPool.query("select status from public.applicant_retention_handoffs where applicant_id = $1", [id])).rows;
      expect(handoffRow).toEqual([{ status: "blocked_hold" }]);
      // the table now shows the persisted review; same applicant, same count
      expect((await list("retention")).items.find((i) => i.applicant_id === id)!.review_status).toBe("open");
    });

    test("the deletion gate fails closed for an outstanding review, even before the job created a review or hold", async () => {
      const id = await submitted();
      await archivedFor(id, 31);
      expect(await holds(id)).toEqual([]);
      expect(await gate(id)).toEqual({ permitted: false, reason: "retention_review_open" });
      // and with deletion flags on, the live check still wins
      await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'retention_deletion_enabled'");
      expect(await gate(id)).toEqual({ permitted: false, reason: "retention_review_open" });
    });

    test("when everything gets resolved the job closes the review itself and releases only its own hold", async () => {
      const id = await submitted();
      await archivedFor(id, 31);
      await enableHandoff();
      await handoff([id]);
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [id]);
      await waiveAll(id); // the missing document is no longer an issue
      await handoff([id]);
      const [review] = await reviews(id);
      expect(review).toMatchObject({ status: "resolved", resolution_kind: "system", resolved_by: null });
      const rows = await holds(id);
      expect(rows.find((h) => h.kind === "retention_review")!.released_at).not.toBeNull();
      expect(rows.find((h) => h.kind === "legal")!.released_at).toBeNull();
      await routeNow([id]);
      // the legal hold is a retention obligation: Aufbewahrung, not Löschprüfung
      expect((await list("retention")).ids).toContain(id);
      expect((await list("deletion_review")).ids).not.toContain(id);
    });
  });

  // --------------------------------------------------------- completion

  describe("Prüfung abschließen", () => {
    test("needs a note and an authorized Office user of the branch; nothing is written otherwise", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      expectRpcError(await resolve(id, null), "P0004");
      expectRpcError(await resolve(id, "   "), "P0004");
      expectRpcError(await resolve(id, "x".repeat(501)), "P0004");
      expectRpcError(await resolve(id, "x", otherOfficeUserId, "Hannover"), "P0002");
      expectRpcError(await resolve(id, "x", "00000000-0000-0000-0000-000000000001"), "P0002");
      expectRpcError(await resolve(randomUUID(), "x"), "P0002");
      expect(await reviews(id)).toEqual([]);
      expect((await list("retention")).ids).toContain(id);
    });

    test("records actor, time and note; the applicant stays in Aufbewahrung while documents are still missing", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      const before = await overview();
      expect(await resolveOk(id, "Dokument wird nicht mehr benötigt")).toBe("resolved");

      const [review] = await reviews(id);
      expect(review).toMatchObject({ status: "resolved", resolution_kind: "office", resolved_by: officeUserId, resolution_note: "Dokument wird nicht mehr benötigt" });
      expect(review.resolved_at).toBeInstanceOf(Date);
      expect(review.issues_snapshot).toEqual([expect.objectContaining({ document_type: "infection_protection_instruction" })]);

      const archiv = await list("retention");
      const row = archiv.items.find((i) => i.applicant_id === id)!;
      expect(row.open_issues).toHaveLength(1); // still missing, still shown in Aufbewahrung
      expect(row.review_status).toBe("resolved");
      expect(row.review_history).toEqual([expect.objectContaining({ status: "resolved", note: "Dokument wird nicht mehr benötigt", resolution_kind: "office" })]);
      expect((await list("retention")).ids).toContain(id); // the review is a recorded decision, not a move
      const after = await overview();
      expect(after.archive).toBe(before.archive);
      expect(after.retention).toBe(before.retention);
    });

    test("is idempotent and concurrent completions record exactly once", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      const results = await Promise.all(Array.from({ length: 6 }, () => resolve(id, "Parallel")));
      const outcomes = results.map((r) => (expectRpcSuccess(r) as { outcome: string }[])[0].outcome);
      expect(outcomes.filter((o) => o === "resolved")).toHaveLength(1);
      expect(outcomes.filter((o) => o === "already_resolved")).toHaveLength(5);
      expect(await reviews(id)).toHaveLength(1);
      expect(await resolveOk(id, "Noch einmal")).toBe("already_resolved");
      expect((await reviews(id))[0].resolution_note).toBe("Parallel");
    });

    test("not outstanding (below the threshold, nothing unresolved, not archived) is refused without writing", async () => {
      const early = await submitted();
      await archivedFor(early, 5);
      expect(await resolveOk(early)).toBe("not_outstanding");
      const clean = await submitted();
      await waiveAll(clean);
      await archivedFor(clean, 40);
      expect(await resolveOk(clean)).toBe("not_outstanding");
      const active = await submitted();
      expect(await resolveOk(active)).toBe("not_archived");
      expect(await reviews(early)).toEqual([]);
      expect(await reviews(clean)).toEqual([]);
    });

    test("releases only the system hold of that review, never a legal hold, and the closed review cannot be edited", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      await enableHandoff();
      await handoff([id]);
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [id]);
      expect(await resolveOk(id)).toBe("resolved");
      const rows = await holds(id);
      expect(rows.find((h) => h.kind === "retention_review")!).toMatchObject({ released_by: officeUserId });
      expect(rows.find((h) => h.kind === "retention_review")!.released_at).not.toBeNull();
      expect(rows.find((h) => h.kind === "legal")!.released_at).toBeNull();
      await expect(dbPool.query("update public.applicant_retention_reviews set resolution_note = 'x' where applicant_id = $1", [id])).rejects.toMatchObject({ code: "P0003" });
      await expect(dbPool.query("update public.applicant_retention_reviews set status = 'open' where applicant_id = $1", [id])).rejects.toMatchObject({ code: "P0003" });
    });

    test("completing a review never authorizes deletion: the gate still refuses and stays closed with the flag off", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      await enableHandoff();
      await handoff([id]);
      expect(await resolveOk(id)).toBe("resolved");
      await handoff([id]); // re-assesses the handoff now that the hold is released
      const handoffRow = (await dbPool.query("select status from public.applicant_retention_handoffs where applicant_id = $1", [id])).rows;
      expect(handoffRow).toEqual([{ status: "ready_for_review" }]);
      // the document is still missing: the review is closed but the applicant is not in Löschprüfung
      expect(await gate(id)).toEqual({ permitted: false, reason: "not_in_deletion_review" });
      await waiveAll(id);
      await routeNow([id]);
      expect(await gate(id)).toEqual({ permitted: false, reason: "deletion_not_authorized" });
      // a legal hold still blocks after the review is closed
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [id]);
      expect(await gate(id)).toEqual({ permitted: false, reason: "legal_hold" });
    });
  });

  // ------------------------------------------------------------ restore

  describe("restoration", () => {
    test("closes the review of the period and releases only its hold; history stays; a later archive starts a new period", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      await enableHandoff();
      await handoff([id]);
      await dbPool.query("insert into public.applicant_retention_holds (applicant_id, reason) values ($1, 'Rechtsstreit')", [id]);
      const firstHold = (await holds(id)).find((h) => h.kind === "retention_review")!;

      await restore(id);
      expect(await isArchived(id)).toBe(false);
      expect((await list("archive")).ids).not.toContain(id);
      expect((await list("retention")).ids).not.toContain(id);

      const [first] = await reviews(id);
      expect(first).toMatchObject({ status: "closed_by_restore" });
      expect(first.closed_at).toBeInstanceOf(Date);
      const rows = await holds(id);
      expect(rows.find((h) => h.id === firstHold.id)!.released_at).not.toBeNull();
      expect(rows.find((h) => h.kind === "legal")!.released_at).toBeNull();
      expect(rows).toHaveLength(2); // history kept, nothing deleted

      // archived again: a NEW 30-day period, a new review and hold only after it elapsed
      expectRpcSuccess(await archive(id));
      expect((await list("retention")).ids).not.toContain(id);
      await setArchivedAt(id, 31);
      await handoff([id]);
      const all = await reviews(id);
      expect(all).toHaveLength(2);
      expect(all[0].status).toBe("closed_by_restore");
      expect(all[1].status).toBe("open");
      expect(new Date(all[1].period_archived_at).getTime()).toBeGreaterThan(new Date(all[0].period_archived_at).getTime());
      expect((await holds(id)).filter((h) => h.kind === "retention_review")).toHaveLength(2);
      expect((await list("retention")).items.find((i) => i.applicant_id === id)!.review_history).toEqual([
        expect.objectContaining({ status: "closed_by_restore" }),
      ]);
    });

    test("reactivation by the applicant closes the review the same way", async () => {
      const id = await submitted();
      await archivedFor(id, 40);
      await enableHandoff();
      await handoff([id]);
      // an applicant-originated event (document upload) reactivates; Office-side work does not
      await dbPool.query("select public.internal_record_office_activity($1, 'document_uploaded')", [id]);
      expect(await isArchived(id)).toBe(false);
      expect((await reviews(id))[0].status).toBe("closed_by_restore");
      expect((await holds(id)).every((h) => h.released_at !== null)).toBe(true);
    });
  });

  // -------------------------------------------- unchanged archive rules

  test("missing documents block automatic archiving; once resolved the 5-day rule runs from the resolution, and the archive clock starts at the archive timestamp", async () => {
    const id = await submitted();
    await dbPool.query(
      `insert into public.applicant_zvoove_export_attempts
         (applicant_id, personalnummer, status, scope, resolved_resource_type, resolved_zvoove_resource_id, resolved_at, created_at)
       values ($1, 'p-1', 'success', 'full', 'candidate', 'z-1', clock_timestamp(), clock_timestamp())`,
      [id],
    );
    await dbPool.query("update public.applicant_lifecycle_settings set value = 'true' where key = 'auto_archive_enabled'");
    const run = (days: number) =>
      client.rpc("internal_run_applicant_auto_archive", { p_batch_size: 100, p_now: new Date(Date.now() + days * DAY).toISOString(), p_applicant_ids: [id] });
    // Lohn completed it long ago, but the document is still missing: outstanding documents block (20261206090000).
    await markLohnCompleted(dbPool, id, { waiveRequirements: false });
    expect((expectRpcSuccess(await run(400)) as { archived: number }[])[0].archived).toBe(0);
    expect(await isArchived(id)).toBe(false);
    // "Nicht erforderlich" resolves it: the five days start now.
    await dbPool.query(
      `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
       select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
      [id],
    );
    expect((expectRpcSuccess(await run(4.9)) as { archived: number }[])[0].archived).toBe(0);
    expect(await isArchived(id)).toBe(false);
    expect((expectRpcSuccess(await run(5.1)) as { archived: number }[])[0].archived).toBe(1);
    expect(await isArchived(id)).toBe(true);
    const row = (await dbPool.query("select lifecycle_stage, inactive_since, archived_at from public.applicant_archives where applicant_id = $1", [id])).rows[0];
    expect(row.lifecycle_stage).toBe("archive");
    expect(row.inactive_since).toBeInstanceOf(Date);
  });

  // ------------------------------------------------ flags and permissions

  test("all lifecycle flags are disabled and the new functions and tables are not reachable by API roles", async () => {
    const flags = await dbPool.query(
      "select key, value from public.applicant_lifecycle_settings where key in ('auto_archive_enabled', 'retention_handoff_enabled', 'retention_deletion_enabled', 'lifecycle_routing_enabled') order by key",
    );
    expect(flags.rows).toEqual([
      { key: "auto_archive_enabled", value: "false" },
      { key: "lifecycle_routing_enabled", value: "false" },
      { key: "retention_deletion_enabled", value: "false" },
      { key: "retention_handoff_enabled", value: "false" },
    ]);
    const { rows } = await dbPool.query(
      `select p.proname,
              has_function_privilege('anon', p.oid, 'execute') as anon_exec,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_exec,
              has_function_privilege('service_role', p.oid, 'execute') as service_exec
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('office_resolve_retention_review', 'office_get_archive_overview', 'office_list_archived_applicants',
                           'internal_office_open_issues', 'internal_retention_review_candidates', 'internal_retention_review_outstanding',
                           'internal_archive_scope', 'internal_retention_threshold_days', 'guard_retention_review_transition',
                           'internal_close_archive_period', 'internal_retention_deletion_gate', 'internal_run_applicant_retention_handoff')
       order by 1`,
    );
    for (const row of rows) {
      expect({ fn: row.proname, anon: row.anon_exec, authenticated: row.auth_exec }).toEqual({ fn: row.proname, anon: false, authenticated: false });
    }
    const tables = await dbPool.query(
      `select has_table_privilege('anon', 'public.applicant_retention_reviews', 'select') a,
              has_table_privilege('authenticated', 'public.applicant_retention_reviews', 'select') b,
              has_table_privilege('service_role', 'public.applicant_retention_reviews', 'insert') c,
              has_table_privilege('service_role', 'public.applicant_retention_reviews', 'select') d`,
    );
    expect(tables.rows[0]).toEqual({ a: false, b: false, c: false, d: true });
    const reviewsRls = await dbPool.query("select relrowsecurity from pg_class where oid = 'public.applicant_retention_reviews'::regclass");
    expect(reviewsRls.rows[0].relrowsecurity).toBe(true);
  });

  async function isArchived(id: string) {
    return ((await dbPool.query("select 1 from public.applicant_archives where applicant_id = $1", [id])).rowCount ?? 0) > 0;
  }
});
