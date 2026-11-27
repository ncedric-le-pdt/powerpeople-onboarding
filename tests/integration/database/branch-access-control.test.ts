import { afterEach, afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  completeEuApplicantProfile,
  saveValidPersonalData,
  verifyRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { BRANCH_VALUES } from "@/lib/data/branches";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";

// This file is the dedicated home for the branch/Standort access-control
// ticket's own cross-branch security assertions — it does not duplicate
// the base-behavior coverage every office_* RPC already has in its own
// file (office-applicants.test.ts, office-applicant-detail.test.ts,
// etc.), which was extended in place to pass p_office_branch. Every test
// here answers exactly one question: can an Office user authorized for
// one branch read or mutate another branch's data by any path, given
// the applicant's real UUID? The answer must always be no, and the
// failure mode must always be indistinguishable from "doesn't exist"
// (P0002/empty-result), never a distinguishable "found but forbidden"
// response — see each RPC's own migration comment
// (20260908091500_branch_standort_rpc_enforcement.sql) for why.
describe.skipIf(!hasIsolatedTestEnvironment)("Branch/Standort access control", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  let adminId: string;
  const adminEmail = generateSyntheticOfficeEmail();
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!" });
    officeUserId = officeUser.userId;
    adminId = (await ensureTestAdminUser(client, dbPool, { email: adminEmail, password: "Test-Password-1!" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, adminEmail);
    await deleteTestOfficeUser(client, officeEmail);
  });

  /**
   * A fully-submitted EU applicant in a specific branch, workflow row at
   * 'new'. Any personal-data override (e.g. firstName, for a search
   * marker) must be applied here, before submission — update_personal_data
   * now calls assert_applicant_in_progress() (a pre-existing lock this
   * migration didn't touch), so it silently no-ops with a P0003 against
   * an already-submitted applicant.
   */
  async function submittedApplicantInBranch(
    branch: string,
    personalDataOverrides: { firstName?: string } = {},
    withDocuments = false,
  ): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    if (branch !== "Mannheim" || personalDataOverrides.firstName) {
      expectRpcSuccess(
        await saveValidPersonalData(client, applicantId, {
          nationality: "Deutschland",
          branch: branch as "Hannover",
          ...personalDataOverrides,
        }),
      );
    }
    // Ticket T11: document upload/confirm requires applicants.status =
    // 'in_progress' — must happen before submit_applicant_onboarding.
    if (withDocuments) {
      await verifyRequiredDocumentsForTest(client, applicantId, actorFor(branch), tracker, branch);
    }
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: withDocuments,
        p_privacy_notice_version: "v1",
      }),
    );
    return applicantId;
  }

  /** The Mannheim user acts in Mannheim; setup in another branch needs an account allowed there. */
  const actorFor = (branch: string) => (branch === "Mannheim" ? officeUserId : adminId);

  async function transition(applicantId: string, targetStatus: string, officeBranch: string) {
    return client.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: targetStatus,
      p_office_user_id: actorFor(officeBranch),
      p_clarification_reason: targetStatus === "missing_info_requested" ? "Bitte Steuer-ID nachreichen" : null,
      p_office_branch: officeBranch,
    });
  }

  /** An export_ready EU applicant in a specific branch. */
  async function exportReadyApplicantInBranch(branch: string): Promise<string> {
    const applicantId = await submittedApplicantInBranch(branch, {}, true);
    expectRpcSuccess(await transition(applicantId, "export_ready", branch));
    return applicantId;
  }

  /** An EU applicant (not necessarily submitted) with one uploaded, reviewable infection_protection_instruction, in a specific branch. */
  async function applicantWithUploadedDocumentInBranch(
    branch: string,
  ): Promise<{ applicantId: string; documentId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: branch as "Hannover" }),
    );
    await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction");
    const requirementId = reqs![0].id as string;

    const fixture = tinyPngFixture();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    expectRpcSuccess(
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id }),
    );

    return { applicantId, documentId: prep.document_id };
  }

  describe("office_list_applicants — branch-scoped filtering and pagination", () => {
    test("p_office_branch is required: omitting it fails with P0004", async () => {
      expectRpcError(await client.rpc("office_list_applicants", {}), "P0004");
    });

    test("a Mannheim-scoped call never returns a Hannover applicant, and total_count reflects only Mannheim rows", async () => {
      const marker = `branch-list-${Date.now()}`;
      const mannheimId = await submittedApplicantInBranch("Mannheim", { firstName: marker });
      const hannoverId = await submittedApplicantInBranch("Hannover", { firstName: marker });

      const result = await client.rpc("office_list_applicants", {
        p_search: marker,
        p_office_branch: "Mannheim",
      });
      const rows = expectRpcSuccess(result) as { items: { applicant_id: string }[]; total_count: number }[];
      const { items, total_count: totalCount } = rows[0];

      expect(items.map((item) => item.applicant_id)).toContain(mannheimId);
      expect(items.map((item) => item.applicant_id)).not.toContain(hannoverId);
      expect(totalCount).toBe(1);
    });
  });

  describe("office_get_dashboard_summary — branch-scoped counts", () => {
    test("p_office_branch is required: omitting it fails with P0004", async () => {
      expectRpcError(await client.rpc("office_get_dashboard_summary", {}), "P0004");
    });

    test("counts and recently-submitted only reflect the requested branch", async () => {
      const mannheimId = await submittedApplicantInBranch("Mannheim");
      const hannoverId = await submittedApplicantInBranch("Hannover");

      const mannheimResult = expectRpcSuccess(
        await client.rpc("office_get_dashboard_summary", { p_office_branch: "Mannheim" }),
      ) as { recently_submitted: { applicant_id: string }[] }[];
      const mannheimIds = mannheimResult[0].recently_submitted.map((r) => r.applicant_id);
      expect(mannheimIds).toContain(mannheimId);
      expect(mannheimIds).not.toContain(hannoverId);

      const hannoverResult = expectRpcSuccess(
        await client.rpc("office_get_dashboard_summary", { p_office_branch: "Hannover" }),
      ) as { recently_submitted: { applicant_id: string }[] }[];
      const hannoverIds = hannoverResult[0].recently_submitted.map((r) => r.applicant_id);
      expect(hannoverIds).toContain(hannoverId);
      expect(hannoverIds).not.toContain(mannheimId);
    });
  });

  describe("office_get_applicant_detail / office_get_applicant_documents — cross-branch denial", () => {
    test("a Hannover applicant's detail is unreachable with p_office_branch='Mannheim', identically to a nonexistent id (P0002)", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");

      const crossBranch = await client.rpc("office_get_applicant_detail", {
        p_applicant_id: hannoverId,
        p_office_branch: "Mannheim",
      });
      const unknown = await client.rpc("office_get_applicant_detail", {
        p_applicant_id: ZERO_UUID,
        p_office_branch: "Mannheim",
      });
      expectRpcError(crossBranch, "P0002");
      expectRpcError(unknown, "P0002");

      const sameBranch = await client.rpc("office_get_applicant_detail", {
        p_applicant_id: hannoverId,
        p_office_branch: "Hannover",
      });
      expectRpcSuccess(sameBranch);
    });

    // T3: the Office detail page now reads office_get_applicant_detail_v2.
    test("office_get_applicant_detail_v2: a Hannover applicant is unreachable with p_office_branch='Mannheim', identically to a nonexistent id (P0002); a missing branch is P0004", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");

      expectRpcError(
        await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: hannoverId, p_office_branch: "Mannheim" }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: ZERO_UUID, p_office_branch: "Mannheim" }),
        "P0002",
      );
      expectRpcError(await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: hannoverId }), "P0004");

      const sameBranch = expectRpcSuccess(
        await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: hannoverId, p_office_branch: "Hannover" }),
      ) as { applicant_id: string }[];
      expect(sameBranch).toHaveLength(1);
      expect(sameBranch[0].applicant_id).toBe(hannoverId);
    });

    test("a Hannover applicant's documents are unreachable with p_office_branch='Mannheim' (P0002)", async () => {
      const { applicantId } = await applicantWithUploadedDocumentInBranch("Hannover");

      expectRpcError(
        await client.rpc("office_get_applicant_documents", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_documents", {
          p_applicant_id: applicantId,
          p_office_branch: "Hannover",
        }),
      ) as unknown[];
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe("office_get_applicant_workflow / workflow_history / office_transition_applicant_workflow — cross-branch denial", () => {
    test("workflow read is denied cross-branch with P0002", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");
      expectRpcError(
        await client.rpc("office_get_applicant_workflow", { p_applicant_id: hannoverId, p_office_branch: "Mannheim" }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("office_get_applicant_workflow_history", {
          p_applicant_id: hannoverId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("a workflow transition is denied cross-branch with P0002, and never mutates the workflow row", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover", {}, true);

      const result = await transition(hannoverId, "export_ready", "Mannheim");
      expectRpcError(result, "P0002");

      const { data: workflowRow } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", hannoverId)
        .single();
      expect(workflowRow!.status).toBe("new");

      expectRpcSuccess(await transition(hannoverId, "export_ready", "Hannover"));
    });
  });

  describe("office_verify_applicant_document / office_reject_applicant_document / office_get_applicant_document_history — cross-branch denial", () => {
    test("verify is denied cross-branch with P0002 and the document stays 'uploaded'", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocumentInBranch("Hannover");

      expectRpcError(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );

      const { data } = await client.from("applicant_documents").select("status").eq("id", documentId).single();
      expect(data!.status).toBe("uploaded");

      // Naming the record's branch is not enough: the Mannheim account may not act in Hannover.
      expectRpcError(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_office_branch: "Hannover",
        }),
        "P0002",
      );

      expectRpcSuccess(
        await client.rpc("office_verify_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: actorFor("Hannover"),
          p_office_branch: "Hannover",
        }),
      );
    });

    test("reject is denied cross-branch with P0002", async () => {
      const { applicantId, documentId } = await applicantWithUploadedDocumentInBranch("Hannover");

      expectRpcError(
        await client.rpc("office_reject_applicant_document", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Bild ist unleserlich",
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("document history is denied cross-branch with P0002", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");
      expectRpcError(
        await client.rpc("office_get_applicant_document_history", {
          p_applicant_id: hannoverId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });
  });

  describe("Document reminders — cross-branch denial and branch-scoped global history", () => {
    test("office_get_applicant_document_reminders is denied cross-branch with P0002", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");
      expectRpcError(
        await client.rpc("office_get_applicant_document_reminders", {
          p_applicant_id: hannoverId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("office_record_document_reminder is denied cross-branch with P0002 and records nothing", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");

      expectRpcError(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: hannoverId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: "applicant@example.invalid",
          p_missing_document_types: ["infection_protection_instruction"],
          p_recovery_token_id: null,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );

      const { data } = await client
        .from("applicant_document_reminders")
        .select("id")
        .eq("applicant_id", hannoverId);
      expect(data).toEqual([]);
    });

    test("office_list_document_reminder_history only returns reminders for the requested branch", async () => {
      const mannheimId = await submittedApplicantInBranch("Mannheim");
      const hannoverId = await submittedApplicantInBranch("Hannover");
      expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: mannheimId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: "mannheim-applicant@example.invalid",
          p_missing_document_types: ["infection_protection_instruction"],
          p_recovery_token_id: null,
          p_office_branch: "Mannheim",
        }),
      );
      expectRpcSuccess(
        await client.rpc("office_record_document_reminder", {
          p_applicant_id: hannoverId,
          p_sent_by: officeUserId,
          p_reminder_type: "office_missing_documents_request",
          p_recipient_email: "hannover-applicant@example.invalid",
          p_missing_document_types: ["infection_protection_instruction"],
          p_recovery_token_id: null,
          p_office_branch: "Hannover",
        }),
      );

      const rows = expectRpcSuccess(
        await client.rpc("office_list_document_reminder_history", {
          p_page: 1,
          p_page_size: 100,
          p_office_branch: "Mannheim",
        }),
      ) as { items: { applicant_id: string }[]; total_count: number }[];
      const ids = rows[0].items.map((item) => item.applicant_id);
      expect(ids).toContain(mannheimId);
      expect(ids).not.toContain(hannoverId);
    });
  });

  describe("Export — cross-branch denial, atomic batch rollback, and branch-scoped global history", () => {
    function recordExport(applicantId: string, filename: string, officeBranch: string) {
      return client.rpc("office_record_applicant_export", {
        p_applicant_id: applicantId,
        p_office_user_id: actorFor(officeBranch),
        p_generated_filename: filename,
        p_office_branch: officeBranch,
      });
    }

    test("office_get_applicant_export_history is denied cross-branch with P0002", async () => {
      const hannoverId = await submittedApplicantInBranch("Hannover");
      expectRpcError(
        await client.rpc("office_get_applicant_export_history", {
          p_applicant_id: hannoverId,
          p_office_branch: "Mannheim",
        }),
        "P0002",
      );
    });

    test("office_record_applicant_export is denied cross-branch with P0002 and never transitions the workflow or writes history", async () => {
      const hannoverId = await exportReadyApplicantInBranch("Hannover");

      expectRpcError(await recordExport(hannoverId, "export.zip", "Mannheim"), "P0002");

      const { data: workflowRow } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", hannoverId)
        .single();
      expect(workflowRow!.status).toBe("export_ready");

      const { data: historyRows } = await client
        .from("applicant_export_history")
        .select("id")
        .eq("applicant_id", hannoverId);
      expect(historyRows).toEqual([]);
    });

    test("a batch mixing an in-branch and a cross-branch applicant is fully rolled back — the in-branch applicant gets no export either", async () => {
      const mannheimId = await exportReadyApplicantInBranch("Mannheim");
      const hannoverId = await exportReadyApplicantInBranch("Hannover");

      const result = await client.rpc("office_record_batch_applicant_export", {
        p_applicant_ids: [mannheimId, hannoverId],
        p_office_user_id: officeUserId,
        p_generated_filename: "batch.zip",
        p_office_branch: "Mannheim",
      });
      expectRpcError(result, "P0002");

      const { data: mannheimHistory } = await client
        .from("applicant_export_history")
        .select("id")
        .eq("applicant_id", mannheimId);
      expect(mannheimHistory).toEqual([]);

      const { data: mannheimWorkflow } = await client
        .from("applicant_office_workflow")
        .select("status")
        .eq("applicant_id", mannheimId)
        .single();
      expect(mannheimWorkflow!.status).toBe("export_ready");
    });

    test("office_list_export_history only returns exports for the requested branch", async () => {
      const mannheimId = await exportReadyApplicantInBranch("Mannheim");
      const hannoverId = await exportReadyApplicantInBranch("Hannover");
      expectRpcSuccess(await recordExport(mannheimId, "mannheim.zip", "Mannheim"));
      expectRpcSuccess(await recordExport(hannoverId, "hannover.zip", "Hannover"));

      const rows = expectRpcSuccess(
        await client.rpc("office_list_export_history", { p_page: 1, p_page_size: 100, p_office_branch: "Mannheim" }),
      ) as { items: { applicant_id: string }[]; total_count: number }[];
      const ids = rows[0].items.map((item) => item.applicant_id);
      expect(ids).toContain(mannheimId);
      expect(ids).not.toContain(hannoverId);
    });
  });

  describe("branch_enum / BRANCH_VALUES parity", () => {
    test("the database enum labels, in order, are exactly BRANCH_VALUES (Berlin present, Bremen absent)", async () => {
      const { rows } = await dbPool.query<{ label: string }>(
        `select e.enumlabel as label
           from pg_enum e
           join pg_type t on t.oid = e.enumtypid
           join pg_namespace n on n.oid = t.typnamespace
          where n.nspname = 'public' and t.typname = 'branch_enum'
          order by e.enumsortorder`,
      );
      const labels = rows.map((r) => r.label);
      expect(labels).toEqual([...BRANCH_VALUES]);
      expect(labels).toContain("Berlin");
      expect(labels).not.toContain("Bremen");
    });

    test("every BRANCH_VALUES entry is accepted as p_office_branch, and Bremen is rejected (22P02)", async () => {
      for (const branch of BRANCH_VALUES) {
        expectRpcSuccess(await client.rpc("office_list_applicants", { p_office_branch: branch }));
      }
      const result = await client.rpc("office_list_applicants", { p_office_branch: "Bremen" });
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe("22P02");
    });

    test("a Berlin applicant is visible to Berlin and never to Mannheim", async () => {
      const marker = `branch-berlin-${Date.now()}`;
      const berlinId = await submittedApplicantInBranch("Berlin", { firstName: marker });
      const mannheimId = await submittedApplicantInBranch("Mannheim", { firstName: marker });

      const berlin = expectRpcSuccess(
        await client.rpc("office_list_applicants", { p_search: marker, p_office_branch: "Berlin" }),
      ) as { items: { applicant_id: string }[] }[];
      const ids = berlin[0].items.map((item) => item.applicant_id);
      expect(ids).toContain(berlinId);
      expect(ids).not.toContain(mannheimId);

      expectRpcError(
        await client.rpc("office_get_applicant_detail", { p_applicant_id: berlinId, p_office_branch: "Mannheim" }),
        "P0002",
      );
      expectRpcError(
        await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: berlinId, p_office_branch: "Mannheim" }),
        "P0002",
      );
    });
  });

  describe("branch is a closed 5-value enum — no arbitrary values possible", () => {
    test("update_personal_data rejects an arbitrary p_branch value at the database level", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);

      const result = await client.rpc("update_personal_data", {
        p_applicant_id: applicantId,
        p_first_name: "Anna",
        p_last_name: "Muster",
        p_date_of_birth: "1990-05-15",
        p_place_of_birth: "Berlin",
        p_country_of_birth: "Deutschland",
        p_nationality: "Deutschland",
        p_salutation: "Herr",
        p_gender: "Männlich",
        p_marital_status: "Ledig",
        p_branch: "Nichtexistente Stadt",
      });
      expect(result.error).not.toBeNull();
      // Postgres reports an invalid enum literal as 22P02
      // (invalid_text_representation) — a type-coercion failure at the
      // wire boundary, before the function body ever runs, so this is
      // not one of this schema's own P00xx application error codes.
      expect(result.error!.code).toBe("22P02");
    });

    test("office_list_applicants rejects an arbitrary p_office_branch value at the database level", async () => {
      const result = await client.rpc("office_list_applicants", { p_office_branch: "Nichtexistente Stadt" });
      expect(result.error).not.toBeNull();
      expect(result.error!.code).toBe("22P02");
    });
  });

  describe("branch backfill logic (migration 20260908090000)", () => {
    test("backfilling a null branch to 'Mannheim' never overwrites an already-non-null branch", async () => {
      await dbPool.query("create temp table backfill_probe (id serial primary key, branch public.branch_enum)");
      try {
        await dbPool.query(
          "insert into backfill_probe (branch) values (null), ('Hannover'), (null), ('Berlin')",
        );

        // The exact backfill statement shape used by both
        // applicant_profiles.branch and office_users.branch in
        // 20260908090000_branch_standort_schema.sql.
        await dbPool.query("update backfill_probe set branch = 'Mannheim' where branch is null");

        const { rows } = await dbPool.query<{ branch: string }>(
          "select branch from backfill_probe order by id",
        );
        expect(rows.map((r) => r.branch)).toEqual(["Mannheim", "Hannover", "Mannheim", "Berlin"]);
      } finally {
        await dbPool.query("drop table backfill_probe");
      }
    });
  });
});
