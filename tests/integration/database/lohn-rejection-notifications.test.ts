import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  officeVerifyDocumentsForTest,
  uploadDocumentOfTypeForTest,
} from "../../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import {
  createExportedApplicantForTest,
  deleteTestLohnUser,
  ensureTestLohnUser,
  generateSyntheticLohnEmail,
} from "../../helpers/lohn-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

// NOTIF-01 database layer (20261203090000). The switch is a single global
// row; it is on only while a test of this file runs.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const REASON = "Die Rückseite ist nicht lesbar.";
const DOC_TYPE = "infection_protection_instruction";
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const PAYLOAD = {
  to: "mannheim@power-people.eu",
  from: "Power People <sender@example.invalid>",
  replyTo: null,
  subject: "Dokument abgelehnt – Test",
  html: "<p>x</p>",
  text: "x",
  templateVersion: "v",
};

type Claim = {
  notification_id: string;
  claim_token: string;
  generation: number;
  branch: string;
  applicant_first_name: string;
  rejection_reason: string;
  rejected_by_name: string;
  document_type: string;
  payload: typeof PAYLOAD | null;
};

describe.skipIf(!hasIsolatedTestEnvironment)("Lohn rejection branch notifications — database layer", { timeout: 60_000 }, () => {
  let client: SupabaseClient;
  let db: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let lohnUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();

  const setEnabled = (enabled: boolean) =>
    db.query("update public.lohn_rejection_notification_settings set enabled = $1", [enabled]);

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    db = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" })).userId;
    lohnUserId = (
      await ensureTestLohnUser(client, { email: lohnEmail, password: "Lohn-Test-Password-1!", fullName: "Lena Lohn" })
    ).userId;
  });

  beforeEach(async () => {
    await db.query("delete from public.lohn_rejection_notifications");
    await setEnabled(true);
  });

  afterEach(async () => {
    await setEnabled(false);
    const ids = tracker.getTrackedApplicantIds();
    if (ids.length > 0) {
      await db.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [ids],
      );
    }
    await tracker.cleanup(client, db);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await db.end();
  });

  const applicant = () => createExportedApplicantForTest(client, tracker, officeUserId);

  const reject = (applicantId: string, documentId: string, reason = REASON) =>
    client.rpc("lohn_reject_document_and_request_replacement", {
      p_lohn_user_id: lohnUserId,
      p_applicant_id: applicantId,
      p_document_id: documentId,
      p_rejection_reason: reason,
    });

  /** The real path to a new rejectable version: replacement upload, Office verification, document export. */
  async function replaceAndExport(applicantId: string, requirementId: string, replacedId: string): Promise<string> {
    const fixture = tinyPngFixture();
    const [prep] = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: replacedId,
      }),
    ) as Array<{ document_id: string; storage_path: string }>;
    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_replacement", {
        p_applicant_id: applicantId,
        p_new_document_id: prep.document_id,
        p_replaced_document_id: replacedId,
      }),
    );
    await officeVerifyDocumentsForTest(client, applicantId, [prep.document_id], officeUserId);
    const [claimed] = expectRpcSuccess(
      await client.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
        p_scope: "documents_only",
      }),
    ) as Array<{ export_claim_token: string }>;
    expectRpcSuccess(
      await client.rpc("zvoove_export_record_document_result", {
        p_claim_token: claimed.export_claim_token,
        p_applicant_id: applicantId,
        p_applicant_document_id: prep.document_id,
        p_sha256_checksum: "b".repeat(64),
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
        p_document_route: "GB",
        p_status: "success",
        p_error_code: null,
        p_error_http_status: null,
        p_zvoove_kontakt_id: 9,
        p_zvoove_contact_id: Math.floor(Math.random() * 1_000_000),
        p_zvoove_contact_db_id: 0,
      }),
    );
    expectRpcSuccess(
      await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: claimed.export_claim_token, p_status: "success" }),
    );
    return prep.document_id;
  }

  async function rows(applicantId: string) {
    const result = await db.query(
      "select * from public.lohn_rejection_notifications where applicant_id = $1 order by created_at",
      [applicantId],
    );
    return result.rows;
  }

  async function rejected() {
    const a = await applicant();
    expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
    const [row] = await rows(a.applicantId);
    return { ...a, documentId: a.documents[DOC_TYPE], id: row.id as string };
  }

  async function claim(documentId: string | null = null): Promise<Claim | undefined> {
    const data = expectRpcSuccess(
      await client.rpc("lohn_rejection_notification_claim", { p_applicant_document_id: documentId }),
    ) as Claim[];
    return data[0];
  }

  const begin = async (c: Claim, payload: object = PAYLOAD) =>
    await client.rpc("lohn_rejection_notification_begin_send", {
      p_notification_id: c.notification_id,
      p_claim_token: c.claim_token,
      p_payload: payload,
    });

  const settle = async (c: Claim, outcome: string, code: string | null = null) =>
    expectRpcSuccess(
      await client.rpc("lohn_rejection_notification_settle", {
        p_notification_id: c.notification_id,
        p_claim_token: c.claim_token,
        p_outcome: outcome,
        p_error_code: code,
        p_provider_message_id: outcome === "accepted" ? "msg-1" : null,
      }),
    );

  const maintain = async () =>
    (expectRpcSuccess(await client.rpc("lohn_rejection_notification_maintain")) as Array<Record<string, number>>)[0];

  const makeDue = (id: string) =>
    db.query("update public.lohn_rejection_notifications set next_attempt_at = now() where id = $1", [id]);
  const age = (id: string) =>
    db.query("update public.lohn_rejection_notifications set claimed_at = now() - interval '31 minutes' where id = $1", [id]);
  const row = async (id: string) =>
    (await db.query("select * from public.lohn_rejection_notifications where id = $1", [id])).rows[0];

  const resolve = (id: string, action: string, ack = false) =>
    db.query("select public.internal_lohn_rejection_notification_resolve($1, $2, 'tester', $3) as status", [id, action, ack]);

  // ------------------------------------------------------------ creation

  describe("creation", () => {
    test("one row per rejection, holding the facts of that moment; replays and concurrent calls add none", async () => {
      const a = await applicant();
      const results = await Promise.all([1, 2, 3].map(() => reject(a.applicantId, a.documents[DOC_TYPE])));
      results.forEach((r) => expect(r.error).toBeNull());
      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE], "anderer Grund"));

      const created = await rows(a.applicantId);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        applicant_document_id: a.documents[DOC_TYPE],
        branch: "Mannheim",
        rejected_by: lohnUserId,
        rejected_by_name: "Lena Lohn",
        applicant_first_name: a.firstName,
        document_type: DOC_TYPE,
        rejection_reason: REASON,
        status: "pending",
        attempts: 0,
        payload: null,
        recipient_email: null,
      });
    });

    test("a different rejected version gets its own row, and so does a rejection after a new upload", async () => {
      const a = await applicant();
      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
      expectRpcSuccess(await reject(a.applicantId, a.documents.residence_permit));
      expect(await rows(a.applicantId)).toHaveLength(2);

      const next = await replaceAndExport(a.applicantId, a.requirementIds[DOC_TYPE], a.documents[DOC_TYPE]);
      expectRpcSuccess(await reject(a.applicantId, next, "wieder unleserlich"));
      const all = await rows(a.applicantId);
      expect(all).toHaveLength(3);
      expect(all.at(-1)).toMatchObject({ applicant_document_id: next, rejection_reason: "wieder unleserlich" });
    });

    test("no row for Lohn acceptance or an Office rejection; accept then reject creates exactly one", async () => {
      const a = await applicant();
      expectRpcSuccess(
        await client.rpc("lohn_check_document", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: a.applicantId,
          p_document_id: a.documents[DOC_TYPE],
        }),
      );
      const other = await createSyntheticApplicant(client);
      tracker.track(other.applicantId);
      await completeEuApplicantProfile(client, other.applicantId, { employmentV2: true });
      const upload = await uploadDocumentOfTypeForTest(client, other.applicantId, DOC_TYPE, tracker);
      expectRpcSuccess(
        await client.rpc("office_reject_document_and_request_replacement", {
          p_applicant_id: other.applicantId,
          p_document_id: upload,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Office",
          p_office_branch: "Mannheim",
        }),
      );
      expect(await rows(other.applicantId)).toHaveLength(0);
      expect(await rows(a.applicantId)).toHaveLength(0);

      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
      expect(await rows(a.applicantId)).toHaveLength(1);
    });

    test("an applicant who gets no applicant email still produces the branch row", async () => {
      const a = await applicant();
      await db.query("update public.applicants set status = 'completed' where id = $1", [a.applicantId]);
      const result = expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE])) as Array<{ reminder_id: string | null }>;
      expect(result[0].reminder_id).toBeNull();
      expect(await rows(a.applicantId)).toHaveLength(1);
    });

    test("an archived applicant's rejection, which the database still accepts, notifies the branch", async () => {
      const a = await applicant();
      const [archived] = expectRpcSuccess(
        await client.rpc("lohn_archive_applicant", {
          p_lohn_user_id: lohnUserId,
          p_applicant_id: a.applicantId,
          p_reason: "Test",
        }),
      ) as Array<{ outcome: string }>;
      expect(archived.outcome).toBe("archived");
      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
      expect(await rows(a.applicantId)).toHaveLength(1);
    });

    test("switch off: no row, and turning it on later never creates one for that rejection", async () => {
      await setEnabled(false);
      const a = await applicant();
      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
      await setEnabled(true);
      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
      await maintain();
      expect(await rows(a.applicantId)).toHaveLength(0);
      expect(await claim()).toBeUndefined();
    });

    test("atomic: if the row cannot be written, the rejection does not commit either", async () => {
      const a = await applicant();
      await db.query(
        "alter table public.lohn_rejection_notifications add constraint notif_test_block check (false) not valid",
      );
      try {
        expect((await reject(a.applicantId, a.documents[DOC_TYPE])).error).not.toBeNull();
        const checks = await db.query("select 1 from public.lohn_document_checks where applicant_id = $1", [a.applicantId]);
        const mails = await db.query(
          "select 1 from public.applicant_document_reminders where rejected_document_id = $1",
          [a.documents[DOC_TYPE]],
        );
        expect(checks.rowCount).toBe(0);
        expect(mails.rowCount).toBe(0);
      } finally {
        await db.query("alter table public.lohn_rejection_notifications drop constraint notif_test_block");
      }
    });

    test("rows go with their applicant", async () => {
      const r = await rejected();
      await db.query("delete from public.applicant_zvoove_document_exports where applicant_document_id = any($1::uuid[])", [
        Object.values(r.documents),
      ]);
      await tracker.cleanup(client, db);
      expect(await row(r.id)).toBeUndefined();
    });
  });

  // ------------------------------------------------------------ delivery

  describe("delivery", () => {
    test("concurrent claims hand a row to exactly one worker", async () => {
      const r = await rejected();
      const claims = await Promise.all([1, 2, 3, 4].map(() => claim(r.documentId)));
      expect(claims.filter(Boolean)).toHaveLength(1);
    });

    test("nothing is claimed or sent while the switch is off", async () => {
      const r = await rejected();
      await setEnabled(false);
      expect(await claim()).toBeUndefined();

      await setEnabled(true);
      const c = (await claim(r.documentId))!;
      await setEnabled(false);
      expect((await begin(c)).data).toBeNull();
      expect(await row(r.id)).toMatchObject({ status: "pending", attempts: 0, payload: null, send_started_at: null });
    });

    test("the message is frozen at the first attempt, repeated unchanged and immutable", async () => {
      const r = await rejected();
      const first = (await claim(r.documentId))!;
      expect((await begin(first)).data).toEqual(PAYLOAD);
      const frozen = await row(r.id);
      expect(frozen.recipient_email).toBe(PAYLOAD.to);
      expect(frozen.payload_sha256).toMatch(/^[0-9a-f]{64}$/);

      expect(await settle(first, "rejected", "rate_limit_exceeded")).toBe(true);
      await makeDue(r.id);
      const second = (await claim(r.documentId))!;
      expect(second.payload).toEqual(PAYLOAD);
      expect((await begin(second, { ...PAYLOAD, to: "berlin@power-people.eu", subject: "anders" })).data).toEqual(PAYLOAD);
      expect((await row(r.id)).payload_sha256).toBe(frozen.payload_sha256);

      for (const change of [
        "payload = jsonb_set(payload, '{subject}', '\"x\"')",
        "recipient_email = 'x@example.invalid'",
        "rejection_reason = 'x'",
        "branch = 'Berlin'",
      ]) {
        await expect(db.query(`update public.lohn_rejection_notifications set ${change} where id = $1`, [r.id])).rejects.toThrow(
          /immutable/,
        );
      }
    });

    test("facts do not follow later changes to the applicant", async () => {
      const r = await rejected();
      // (The branch of an exported applicant cannot change; the name can.)
      await db.query("update public.applicant_profiles set first_name = 'Neu' where applicant_id = $1", [r.applicantId]);
      expect(await claim(r.documentId)).toMatchObject({ branch: "Mannheim", applicant_first_name: r.firstName });
    });

    test("begin_send refuses a foreign claim, a second marker and an incomplete message", async () => {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      expect((await begin({ ...c, claim_token: ZERO_UUID })).data).toBeNull();
      expectRpcError(await begin(c, { ...PAYLOAD, to: "" }), "P0004");
      expect((await begin(c)).data).toEqual(PAYLOAD);
      expect((await begin(c)).data).toBeNull();
    });

    test("acceptance marks the row sent and erases the content, keeping audit data", async () => {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      await begin(c);
      expect(await settle(c, "accepted")).toBe(true);
      expect(await settle(c, "accepted")).toBe(false);
      const sent = await row(r.id);
      expect(sent).toMatchObject({
        status: "sent",
        provider_message_id: "msg-1",
        recipient_email: PAYLOAD.to,
        branch: "Mannheim",
        payload: null,
        rejection_reason: null,
        applicant_first_name: null,
        applicant_last_name: null,
        rejected_by_name: null,
      });
      expect(sent.payload_sha256).not.toBeNull();
      expect(sent.content_erased_at).not.toBeNull();
    });

    test("acceptance cannot be recorded without a send marker", async () => {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      expect(await settle(c, "accepted")).toBe(false);
      expect((await row(r.id)).status).toBe("sending");
    });

    test("definite refusals back off and end after five attempts", async () => {
      const r = await rejected();
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const c = (await claim(r.documentId))!;
        await begin(c);
        await settle(c, "rejected", "validation_error");
        if (attempt < 5) {
          expect(await claim(r.documentId)).toBeUndefined();
          await makeDue(r.id);
        }
      }
      await makeDue(r.id);
      expect(await claim(r.documentId)).toBeUndefined();
      expect(await row(r.id)).toMatchObject({ status: "failed", attempts: 5, last_error_code: "validation_error" });
    });

    test("unknown is never claimed or reset again, by any application function", async () => {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      await begin(c);
      await settle(c, "unknown", "SEND_THREW");
      await makeDue(r.id);
      await age(r.id);
      await maintain();
      expect(await claim()).toBeUndefined();
      expect(await settle(c, "rejected")).toBe(false);
      expect((await begin(c)).data).toBeNull();
      expect(await row(r.id)).toMatchObject({ status: "unknown", attempts: 1 });
      expect((await maintain()).unknown_count).toBe(1);
    });

    test("a late acceptance by the same worker resolves an unknown row", async () => {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      await begin(c);
      await age(r.id);
      expect((await maintain()).reaped_unknown).toBe(1);
      expect(await settle(c, "accepted")).toBe(true);
      expect((await row(r.id)).status).toBe("sent");
    });

    test("a stale claim without a send marker is safe to retry; the old worker is fenced out", async () => {
      const r = await rejected();
      const old = (await claim(r.documentId))!;
      await age(r.id);
      await maintain();
      expect((await row(r.id)).status).toBe("pending");
      const fresh = (await claim(r.documentId))!;
      expect((await begin(old)).data).toBeNull();
      expect(await settle(old, "unknown")).toBe(false);
      expect((await begin(fresh)).data).toEqual(PAYLOAD);
    });

    test("a fresh claim is left alone", async () => {
      const r = await rejected();
      await claim(r.documentId);
      await maintain();
      expect((await row(r.id)).status).toBe("sending");
    });

    test("content is erased after 90 days; unknown stays unknown, pending expires", async () => {
      const a = await applicant();
      expectRpcSuccess(await reject(a.applicantId, a.documents[DOC_TYPE]));
      expectRpcSuccess(await reject(a.applicantId, a.documents.residence_permit));
      const c = (await claim(a.documents[DOC_TYPE]))!;
      await begin(c);
      await settle(c, "unknown");
      // rejected_at is immutable by design, so the test disables the guard to age the rows.
      await db.query("alter table public.lohn_rejection_notifications disable trigger lohn_rejection_notifications_immutable");
      await db.query("update public.lohn_rejection_notifications set rejected_at = now() - interval '91 days'");
      await db.query("alter table public.lohn_rejection_notifications enable trigger lohn_rejection_notifications_immutable");
      await maintain();

      const all = await rows(a.applicantId);
      expect(all.map((x) => x.status).sort()).toEqual(["failed", "unknown"]);
      for (const x of all) {
        expect(x).toMatchObject({ payload: null, rejection_reason: null, applicant_last_name: null });
      }
      await expect(resolve(c.notification_id, "resend", true)).rejects.toThrow(/erased/);
    });
  });

  // ------------------------------------------------------ reconciliation

  describe("manual reconciliation", () => {
    async function unknownRow() {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      await begin(c);
      await settle(c, "unknown", "SEND_THREW");
      return { ...r, claim: c };
    }

    test("resending an unknown row demands the duplicate-risk acknowledgement and repeats the same message", async () => {
      const r = await unknownRow();
      await expect(resolve(r.id, "resend")).rejects.toThrow(/may have been delivered/);
      expect((await row(r.id)).status).toBe("unknown");

      await resolve(r.id, "resend", true);
      expect(await row(r.id)).toMatchObject({ status: "pending", attempts: 0, generation: 1, resolution: "resend_requested", resolved_by: "tester" });
      expect(await settle(r.claim, "accepted")).toBe(false);
      const again = (await claim(r.documentId))!;
      expect(again).toMatchObject({ generation: 1, payload: PAYLOAD });
    });

    test("delivered and close end the row without sending and erase the content", async () => {
      const a = await unknownRow();
      expect((await resolve(a.id, "delivered")).rows[0].status).toBe("sent");
      expect(await row(a.id)).toMatchObject({ resolution: "confirmed_delivered", payload: null });
      const b = await unknownRow();
      expect((await resolve(b.id, "close")).rows[0].status).toBe("closed");
      expect(await row(b.id)).toMatchObject({ resolution: "closed_without_send", payload: null, sent_at: null });
      expect(await claim()).toBeUndefined();
    });

    test("a failed row is rebuilt under a new generation", async () => {
      const r = await rejected();
      const c = (await claim(r.documentId))!;
      await begin(c);
      await settle(c, "blocked", "X");
      await resolve(r.id, "resend");
      const again = (await claim(r.documentId))!;
      expect(again).toMatchObject({ generation: 2, payload: null });
    });

    test("pending and sent rows cannot be resolved", async () => {
      const r = await rejected();
      await expect(resolve(r.id, "close")).rejects.toThrow(/resolvable/);
    });
  });

  // ---------------------------------------------------------- privileges

  describe("privileges", () => {
    const APP_FUNCTIONS = [
      "lohn_rejection_notification_begin_send",
      "lohn_rejection_notification_claim",
      "lohn_rejection_notification_maintain",
      "lohn_rejection_notification_settle",
    ];

    test("no API role has any privilege on the tables", async () => {
      const { rows: grants } = await db.query(`
        select t.name, r.role, p.privilege
        from (values ('public.lohn_rejection_notifications'), ('public.lohn_rejection_notification_settings')) t(name),
             (values ('anon'), ('authenticated'), ('service_role')) r(role),
             (values ('select'), ('insert'), ('update'), ('delete'), ('truncate'), ('references'), ('trigger')) p(privilege)
        where has_table_privilege(r.role, t.name, p.privilege)`);
      expect(grants).toEqual([]);
      const { rows: security } = await db.query(
        "select relrowsecurity from pg_class where relname like 'lohn_rejection_notification%' and relkind = 'r'",
      );
      expect(security).toEqual([{ relrowsecurity: true }, { relrowsecurity: true }]);
    });

    test("service_role executes exactly the four application functions; browser roles none", async () => {
      const { rows: grants } = await db.query(`
        select r.role, p.proname
        from pg_proc p, (values ('anon'), ('authenticated'), ('service_role')) r(role)
        where p.pronamespace = 'public'::regnamespace
          and p.proname like '%lohn_rejection_notification%'
          and has_function_privilege(r.role, p.oid, 'execute')
        order by 1, 2`);
      expect(grants).toEqual(APP_FUNCTIONS.map((proname) => ({ role: "service_role", proname })));
    });

    test("every function is SECURITY DEFINER-safe (empty search_path) and anon is refused", async () => {
      const { rows: unsafe } = await db.query(`
        select proname from pg_proc
        where pronamespace = 'public'::regnamespace and proname like '%lohn_rejection_notification%'
          and prosecdef and not coalesce(proconfig @> array['search_path=""'], false)`);
      expect(unsafe).toEqual([]);
      const anon = createTestAnonClient();
      expectPermissionDenied(await anon.rpc("lohn_rejection_notification_maintain"));
      expectPermissionDenied(await anon.rpc("lohn_rejection_notification_claim", { p_applicant_document_id: null }));
      expect((await client.from("lohn_rejection_notifications").select("id")).error?.code).toBe("42501");
      expectPermissionDenied(
        await client.rpc("internal_lohn_rejection_notification_resolve", {
          p_notification_id: ZERO_UUID,
          p_action: "resend",
          p_operator: "x",
          p_acknowledge_duplicate_risk: true,
        }),
      );
    });
  });
});
