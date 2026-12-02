import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import {
  createExportedApplicantForTest,
  deleteTestLohnUser,
  ensureTestLohnUser,
  generateSyntheticLohnEmail,
} from "../../helpers/lohn-fixtures";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { BRANCH_VALUES, type Branch } from "@/lib/data/branches";
import {
  FORM_CATALOG_2026_11_05_V4,
  FORM_VERSION_2026_11_05_V4,
  ONBOARDING_FORM_VERSION,
} from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";

// Every branch goes through the same workflow and is isolated from every other
// one. Everything is generated from BRANCH_VALUES, so a further branch is
// covered without editing this file.
//
// The Zvoove office ids below are synthetic and exist only while this file
// runs. No real office id of any branch other than the seeded Mannheim one is
// known to the repository.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const SYNTHETIC_OFFICE_BASE = 987_600;
const OFFICE_ID = Object.fromEntries(BRANCH_VALUES.map((b, i) => [b, SYNTHETIC_OFFICE_BASE + i])) as Record<Branch, number>;
const UNMAPPED_OFFICE_ID = 987_699;

type Staff = { office: string; lohn: string };
type Exported = Awaited<ReturnType<typeof createExportedApplicantForTest>>;
type Items = { items: { applicant_id?: string }[]; total_count: number }[];

describe.skipIf(!hasIsolatedTestEnvironment)("every branch: workflow and isolation", () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const staff = {} as Record<Branch, Staff>;
  const applicants = {} as Record<Branch, Exported>;
  const officeEmails: string[] = [];
  const lohnEmails: string[] = [];
  const inboundResourceIds: string[] = [];

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    for (const branch of BRANCH_VALUES) {
      await pool.query("insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, $2)", [
        OFFICE_ID[branch],
        branch,
      ]);
      const officeEmail = generateSyntheticOfficeEmail();
      const lohnEmail = generateSyntheticLohnEmail();
      officeEmails.push(officeEmail);
      lohnEmails.push(lohnEmail);
      const password = "Test-Password-1!";
      staff[branch] = {
        office: (await ensureTestOfficeUser(client, { email: officeEmail, password, branch })).userId,
        lohn: (await ensureTestLohnUser(client, { email: lohnEmail, password, branch })).userId,
      };
      applicants[branch] = await createExportedApplicantForTest(client, tracker, staff[branch].office, {
        eu: true,
        branch,
        zvooveOfficeId: OFFICE_ID[branch],
      });
    }
  }, 180_000);

  afterAll(async () => {
    await pool.query("delete from public.zvoove_inbound_candidates where zvoove_resource_id = any($1)", [inboundResourceIds]);
    await pool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [tracker.getTrackedApplicantIds()],
    );
    await tracker.cleanup(client, pool);
    for (const email of officeEmails) await deleteTestOfficeUser(client, email);
    for (const email of lohnEmails) await deleteTestLohnUser(client, email);
    await pool.query("delete from public.zvoove_office_branches where zvoove_office_id = any($1::int[])", [
      Object.values(OFFICE_ID),
    ]);
    await pool.end();
  }, 120_000);

  const others = (branch: Branch) => BRANCH_VALUES.filter((b) => b !== branch);

  /** A foreign caller learns nothing: "not found", or an empty answer. */
  function expectNothing(result: { data: unknown; error: { code?: string } | null }, label: string) {
    if (result.error) {
      expect(["P0002", "42501"], label).toContain(result.error.code);
      return;
    }
    const empty = result.data === null || (Array.isArray(result.data) && result.data.length === 0);
    expect(empty, `${label} returned ${JSON.stringify(result.data)?.slice(0, 200)}`).toBe(true);
  }

  const OFFICE_READS = [
    "office_get_applicant_detail",
    "office_get_applicant_detail_v2",
    "office_get_applicant_bank",
    "office_get_applicant_documents",
    "office_get_applicant_document_history",
    "office_get_applicant_document_reminders",
    "office_get_applicant_export_history",
    "office_get_applicant_information_requests",
    "office_get_applicant_workflow",
    "office_get_applicant_workflow_history",
    "office_get_belehrung_completion_document",
    "office_get_belehrung_completion_export",
    "office_get_belehrung_employee",
    "office_get_belehrung_invitation_state",
    "office_get_belehrung_progress",
    "office_get_document_export_states",
    "office_get_submission_receipt",
    "office_list_unsent_rejection_notifications",
  ];

  const LOHN_READS = [
    "lohn_get_applicant_review",
    "lohn_get_review_documents",
    "lohn_get_applicant_profile",
    "lohn_get_applicant_bank",
    "lohn_get_review_progress",
    "lohn_get_archived_applicant_detail",
    "lohn_get_submission_receipt",
    "lohn_get_belehrung_completion_document",
  ];

  describe.each(BRANCH_VALUES)("%s", (branch) => {
    test("the applicant, the Zvoove link and the export belong to this branch", async () => {
      const { rows } = await pool.query(
        `select p.branch as profile, l.branch as link, l.zvoove_office_id as office
           from public.applicant_profiles p join public.zvoove_links l using (applicant_id)
          where p.applicant_id = $1`,
        [applicants[branch].applicantId],
      );
      expect(rows).toEqual([{ profile: branch, link: branch, office: OFFICE_ID[branch] }]);
    });

    test("Office lists show this branch's applicant and nobody else's", async () => {
      const own = applicants[branch].applicantId;
      const listed = async (fn: string, args: Record<string, unknown>) =>
        (expectRpcSuccess(await client.rpc(fn, { ...args, p_office_branch: branch })) as Items)[0].items.map(
          (item) => item.applicant_id,
        );

      for (const [fn, args] of [
        ["office_list_applicants", { p_page_size: 100 }],
        ["office_list_export_activity", { p_page: 1, p_page_size: 100 }],
        ["office_list_belehrungen", { p_view: "exportiert", p_page: 1, p_page_size: 100 }],
      ] as const) {
        const ids = await listed(fn, args);
        expect(ids, fn).toContain(own);
        for (const other of others(branch)) expect(ids, `${fn} ${other}`).not.toContain(applicants[other].applicantId);
      }
    });

    test("Office reads of another branch's applicant return nothing", async () => {
      const own = expectRpcSuccess(
        await client.rpc("office_get_applicant_detail", {
          p_applicant_id: applicants[branch].applicantId,
          p_office_branch: branch,
        }),
      ) as unknown[];
      expect(own).toHaveLength(1);

      for (const other of others(branch)) {
        for (const fn of OFFICE_READS) {
          const result = await client.rpc(fn, {
            p_applicant_id: applicants[other].applicantId,
            p_office_branch: branch,
          });
          expectNothing(result, `${fn} ${branch} -> ${other}`);
        }
      }
    });

    test("Office writes on another branch's applicant are refused", async () => {
      for (const other of others(branch)) {
        const target = applicants[other].applicantId;
        const documentId = applicants[other].documents.infection_protection_instruction;
        const requirementId = applicants[other].requirementIds.infection_protection_instruction;
        const actor = { p_office_user_id: staff[branch].office, p_office_branch: branch };
        const attempts: [string, Record<string, unknown>][] = [
          ["office_verify_applicant_document", { p_applicant_id: target, p_document_id: documentId }],
          ["office_reject_applicant_document", { p_applicant_id: target, p_document_id: documentId, p_rejection_reason: "x" }],
          ["office_transition_applicant_workflow", { p_applicant_id: target, p_target_status: "export_ready" }],
          ["office_complete_document_requirement", { p_applicant_id: target, p_requirement_id: requirementId }],
          ["office_set_document_not_required", { p_applicant_id: target, p_requirement_id: requirementId }],
          ["office_archive_applicant", { p_applicant_id: target, p_reason: "x" }],
          ["office_restore_applicant", { p_applicant_id: target }],
          ["office_resolve_retention_review", { p_applicant_id: target, p_note: "x" }],
          ["office_suppress_applicant_onboarding", { p_applicant_id: target }],
        ];
        for (const [fn, args] of attempts) {
          const result = await client.rpc(fn, { ...args, ...actor });
          // "Not found", or "not allowed" where an action is reserved for a role an Office user does not have.
          expect(["P0002", "42501"], `${fn} ${branch} -> ${other}: ${JSON.stringify(result.data)}`).toContain(
            result.error?.code,
          );
        }
      }
    });

    test("Lohn sees this branch's applicant only, and cannot read or change another branch's", async () => {
      const lohn = staff[branch].lohn;
      const list = expectRpcSuccess(
        await client.rpc("lohn_list_reviews", { p_lohn_user_id: lohn, p_state: "exported", p_page: 1, p_page_size: 100 }),
      ) as Items;
      const ids = list[0].items.map((item) => item.applicant_id);
      expect(ids).toContain(applicants[branch].applicantId);
      for (const other of others(branch)) expect(ids).not.toContain(applicants[other].applicantId);

      expect(
        expectRpcSuccess(
          await client.rpc("lohn_get_applicant_review", {
            p_lohn_user_id: lohn,
            p_applicant_id: applicants[branch].applicantId,
          }),
        ),
      ).toHaveLength(1);

      for (const other of others(branch)) {
        const target = { p_lohn_user_id: lohn, p_applicant_id: applicants[other].applicantId };
        const documentId = applicants[other].documents.infection_protection_instruction;
        for (const fn of LOHN_READS) {
          expectNothing(await client.rpc(fn, target), `${fn} ${branch} -> ${other}`);
        }
        expectNothing(
          await client.rpc("lohn_get_document_storage_path", { ...target, p_document_id: documentId }),
          `storage path ${branch} -> ${other}`,
        );
        expectRpcError(await client.rpc("lohn_check_document", { ...target, p_document_id: documentId }), "P0002");
        expectRpcError(
          await client.rpc("lohn_reject_document_and_request_replacement", {
            ...target,
            p_document_id: documentId,
            p_rejection_reason: "x",
          }),
          "P0002",
        );
        expectRpcError(await client.rpc("lohn_archive_applicant", { ...target, p_reason: "x" }), "P0002");
        expectRpcError(await client.rpc("lohn_restore_applicant", target), "P0002");
      }
    });

    test("an Office user cannot act under another branch's name", async () => {
      for (const other of others(branch)) {
        expectRpcError(
          await client.rpc("office_archive_applicant", {
            p_applicant_id: applicants[other].applicantId,
            p_office_user_id: staff[branch].office,
            p_office_branch: other,
            p_reason: "x",
          }),
          "P0002",
        );
      }
    });

    const dueIn30Days = async () => {
      const inThirtyDays = new Date(Date.now() + 30 * 24 * 3600 * 1000);
      const { rows } = await pool.query(
        "select 1 from public.internal_applicants_due_for_auto_archive($1, 5, array[$2]::uuid[])",
        [inThirtyDays, applicants[branch].applicantId],
      );
      return rows.length;
    };

    test("is not due for automatic archiving before Lohn has completed it, however long it waits", async () => {
      expect(await dueIn30Days()).toBe(0);
    });

    test("Lohn review, then archive (Lohn only) and restore", async () => {
      const target = { p_lohn_user_id: staff[branch].lohn, p_applicant_id: applicants[branch].applicantId };
      const documentId = applicants[branch].documents.infection_protection_instruction;

      expectRpcSuccess(await client.rpc("lohn_check_document", { ...target, p_document_id: documentId }));
      expectRpcSuccess(
        await client.rpc("lohn_complete_applicant_review", { ...target, p_acknowledged_document_ids: [documentId] }),
      );
      // completed by Lohn with nothing outstanding: due under the Lohn rule in every branch (the rule's effective date
      // is the migration time, so the clock is the completion: five days after it)
      expect(await dueIn30Days()).toBe(1);

      // An exported applicant is Lohn's to archive, in every branch.
      expect(
        expectRpcSuccess(
          await client.rpc("office_archive_applicant", {
            p_applicant_id: target.p_applicant_id,
            p_office_user_id: staff[branch].office,
            p_office_branch: branch,
            p_reason: "Test",
          }),
        ),
      ).toEqual([{ outcome: "exported_to_lohn" }]);

      expect(expectRpcSuccess(await client.rpc("lohn_archive_applicant", { ...target, p_reason: "Test" }))).toEqual([
        { outcome: "archived" },
      ]);
      expect(expectRpcSuccess(await client.rpc("lohn_restore_applicant", target))).toEqual([{ outcome: "restored" }]);
    });
  });

  describe("questionnaire catalog", () => {
    type Field = { id: string; status: string; value: string; value_label: string | null; value_offered: boolean };

    async function branchField(applicantId: string) {
      const { rows } = await pool.query(
        "select form_version, snapshot from public.applicant_submissions where applicant_id = $1",
        [applicantId],
      );
      const snapshot = rows[0].snapshot as { sections: { fields: Field[] }[] };
      const field = snapshot.sections.flatMap((s) => s.fields).find((f) => f.id === "personal.branch")!;
      return { version: rows[0].form_version as string, field };
    }

    test.each(BRANCH_VALUES)("a %s applicant submits under the current catalog with an offered, labelled branch", async (branch) => {
      const { applicantId } = await createSubmittedApplicant(client, tracker, { personal: { branch } });
      const { version, field } = await branchField(applicantId);
      expect(version).toBe(ONBOARDING_FORM_VERSION);
      expect(field).toMatchObject({ status: "answered", value: branch, value_label: branch, value_offered: true });
    });

    test("a page rendered before v5 (catalog v4) can still submit for an existing branch", async () => {
      const created = await createSubmittedApplicantWithCatalogV4("Mannheim");
      const { version, field } = await branchField(created);
      expect(version).toBe(FORM_VERSION_2026_11_05_V4);
      expect(field).toMatchObject({ value: "Mannheim", value_label: "Mannheim", value_offered: true });
    });

    async function createSubmittedApplicantWithCatalogV4(branch: Branch): Promise<string> {
      // The shared fixture submits with the current catalog, so it is reused up to the last step.
      const helpers = await import("../../helpers/applicant-fixtures");
      const created = await createSyntheticApplicant(client);
      tracker.track(created.applicantId);
      const id = created.applicantId;
      expectRpcSuccess(await saveValidPersonalData(client, id, { nationality: "Deutschland", branch }));
      expectRpcSuccess(await helpers.saveValidAddress(client, id));
      expectRpcSuccess(await helpers.saveValidEmploymentV2(client, id, { desiredStartDate: "2027-01-01" }));
      expectRpcSuccess(await helpers.saveValidBankDetails(client, id));
      expectRpcSuccess(await helpers.saveValidAdditionalInfo(client, id));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding_v2", {
          p_applicant_id: id,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
          p_form_version: FORM_VERSION_2026_11_05_V4,
          p_catalog_sha256: catalogSha256(FORM_CATALOG_2026_11_05_V4),
          p_session_resume_token_id: created.resumeTokenId,
        }),
      );
      return id;
    }
  });

  describe("Zvoove office mapping", () => {
    const importArgs = (inboundId: string, claimToken: string, resourceId: string, officeId: number) => ({
      p_inbound_candidate_id: inboundId,
      p_claim_token: claimToken,
      p_personalnummer: resourceId,
      p_zvoove_resource_id: resourceId,
      p_zvoove_office_id: officeId,
      p_first_name: "Test",
      p_last_name: "Import",
      p_email: `import-${randomUUID()}@example.invalid`,
      p_phone: "+49 40 0000000",
      p_resume_token_hash: randomUUID().replaceAll("-", ""),
      p_personalnummer_source: "candidate_id",
    });

    async function claimedInboundRow(officeId: number) {
      const resourceId = `${Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)}`;
      inboundResourceIds.push(resourceId);
      const claimToken = randomUUID();
      const { rows } = await pool.query<{ id: string }>(
        `insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id, claim_token, claimed_at)
         values ($1, 'discovered', $2, $3, now()) returning id`,
        [resourceId, officeId, claimToken],
      );
      return { inboundId: rows[0].id, claimToken, resourceId };
    }

    const invitationIds = async (branch: Branch) =>
      JSON.stringify(
        expectRpcSuccess(
          await client.rpc("office_list_zvoove_invitations", { p_page: 1, p_page_size: 100, p_office_branch: branch }),
        ),
      );

    test("an unmapped office imports nothing and appears in no branch's Einladungen", async () => {
      const row = await claimedInboundRow(UNMAPPED_OFFICE_ID);
      expectRpcError(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs(row.inboundId, row.claimToken, row.resourceId, UNMAPPED_OFFICE_ID),
        ),
        "P0004",
      );
      const { rows } = await pool.query(
        `select (select count(*) from public.zvoove_links where zvoove_resource_id = $1)::int as links,
                (select applicant_id from public.zvoove_inbound_candidates where id = $2) as applicant`,
        [row.resourceId, row.inboundId],
      );
      expect(rows[0]).toEqual({ links: 0, applicant: null });
      for (const branch of BRANCH_VALUES) expect(await invitationIds(branch)).not.toContain(row.inboundId);
    });

    test.each(BRANCH_VALUES)("a mapped office assigns %s and only that branch sees the invitation", async (branch) => {
      const row = await claimedInboundRow(OFFICE_ID[branch]);
      expectRpcSuccess(
        await client.rpc(
          "zvoove_inbound_import_candidate",
          importArgs(row.inboundId, row.claimToken, row.resourceId, OFFICE_ID[branch]),
        ),
      );
      const { rows } = await pool.query(
        `select p.applicant_id, p.branch from public.applicant_profiles p
           join public.zvoove_inbound_candidates c on c.applicant_id = p.applicant_id where c.id = $1`,
        [row.inboundId],
      );
      expect(rows[0].branch).toBe(branch);
      tracker.track(rows[0].applicant_id);

      expect(await invitationIds(branch)).toContain(row.inboundId);
      for (const other of others(branch)) expect(await invitationIds(other)).not.toContain(row.inboundId);
    });

    test.each(BRANCH_VALUES)("a %s applicant cannot be linked through another branch's office", async (branch) => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcSuccess(await saveValidPersonalData(client, applicantId, { branch }));
      expectRpcError(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: `x-${randomUUID()}`,
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000002",
          p_zvoove_office_id: OFFICE_ID[others(branch)[0]],
        }),
        "P0004",
      );
    });
  });
});
