import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  completeNonEuApplicantProfile,
  createSyntheticApplicant,
  officeVerifyDocumentsForTest,
  saveValidPersonalData,
  uploadDocumentOfTypeForTest,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";
import type { TestApplicantTracker } from "../helpers/test-data";
import type { SupabaseClient } from "@supabase/supabase-js";

// Incremental Zvoove export: the applicant transfer no longer waits for
// documents, and documents are transferred later, independently.
//
// No test here can reach Zvoove: playwright.config.ts starts the app with
// an empty ZVOOVE_API_KEY, so every Zvoove request fails closed before any
// network call. What is proven here is everything around that boundary —
// the workflow gate, what Office sees per document, which action is
// offered, that the server action reaches the documents-only claim path,
// that nothing is written to Zvoove-side evidence when it cannot reach
// Zvoove, and that another branch's applicant is unreachable. The
// success/partial/failure rendering of a real transfer result is covered
// by the component tests, the orchestration by the unit tests, and the
// claim/finalize/idempotency rules by the database integration tests.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

const TRANSFER_BUTTON = "Neue Dokumente an zvoove übertragen";

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

type SeededApplicant = { applicantId: string; officeUserId: string; documents: Record<string, string> };

/**
 * A submitted non-EU applicant (three document requirements: Aufenthaltstitel
 * and Arbeitserlaubnis optional, Infektionsschutzbelehrung required) with
 * exactly the requested documents uploaded, before submission.
 */
async function submittedApplicant(
  serviceClient: SupabaseClient,
  tracker: TestApplicantTracker,
  uploads: string[],
  branch: "Mannheim" | "Hannover" = "Mannheim",
): Promise<SeededApplicant> {
  const marker = `e2eincr${randomUUID().slice(0, 8)}`;
  const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
  tracker.track(applicantId);
  await completeNonEuApplicantProfile(serviceClient, applicantId, undefined, { employmentV2: true });
  if (branch !== "Mannheim") {
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Kamerun", branch }));
  }
  const documents: Record<string, string> = {};
  for (const documentType of uploads) {
    documents[documentType] = await uploadDocumentOfTypeForTest(serviceClient, applicantId, documentType, tracker);
  }
  expectRpcSuccess(
    await serviceClient.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: true,
      p_privacy_notice_version: "v1",
    }),
  );
  const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
  return { applicantId, officeUserId, documents };
}

async function linkToZvoove(serviceClient: SupabaseClient, applicantId: string): Promise<void> {
  expectRpcSuccess(
    await serviceClient.rpc("zvoove_create_link", {
      p_applicant_id: applicantId,
      p_personalnummer: `e2e-incr-${randomUUID()}`,
      p_resource_type: "candidate",
      p_zvoove_resource_id: "300000001",
      p_zvoove_office_id: 100,
    }),
  );
}

async function markExportReady(serviceClient: SupabaseClient, applicantId: string, officeUserId: string, branch = "Mannheim") {
  expectRpcSuccess(
    await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: "export_ready",
      p_office_user_id: officeUserId,
      p_clarification_reason: null,
      p_office_branch: branch,
    }),
  );
}

/** Real full-export bookkeeping (claim, optional per-document evidence, finalize) without any Zvoove call. */
async function recordFullExport(
  serviceClient: SupabaseClient,
  applicantId: string,
  officeUserId: string,
  evidence: { documentId: string; status: "success" | "reconciliation_required" | "failed"; route: string }[],
): Promise<void> {
  const claim = expectRpcSuccess(
    await serviceClient.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
      p_office_user_id: officeUserId,
    }),
  ) as Array<{ export_claim_token: string }>;
  const token = claim[0].export_claim_token;
  for (const item of evidence) {
    expectRpcSuccess(
      await serviceClient.rpc("zvoove_export_record_document_result", {
        p_claim_token: token,
        p_applicant_id: applicantId,
        p_applicant_document_id: item.documentId,
        p_sha256_checksum: "c".repeat(64),
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
        p_document_route: item.route,
        p_status: item.status,
        p_error_code: item.status === "success" ? null : "timeout",
        p_error_http_status: null,
        p_zvoove_kontakt_id: item.status === "success" ? 9 : null,
        p_zvoove_contact_id: item.status === "success" ? 5 : null,
        p_zvoove_contact_db_id: item.status === "success" ? 0 : null,
      }),
    );
  }
  expectRpcSuccess(
    await serviceClient.rpc("zvoove_export_finalize_attempt", {
      p_claim_token: token,
      p_status: evidence.some((e) => e.status !== "success") ? "partial_success" : "success",
    }),
  );
}

function documentRow(page: Page, label: string) {
  return page.getByRole("row", { name: new RegExp(label) });
}

test.describe("Incremental Zvoove export", () => {
  test.describe.configure({ mode: "serial" });

  test.afterEach(async ({ dbPool, tracker }) => {
    // Per-document export evidence is RESTRICT-protected by design; tests that seed it clear it first.
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length > 0) {
      await dbPool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [applicantIds],
      );
    }
  });

  test("an applicant with only 1 of 3 documents can be marked Exportbereit; the missing ones do not block", async ({ page, serviceClient, tracker }) => {
    const { applicantId, documents, officeUserId } = await submittedApplicant(serviceClient, tracker, ["infection_protection_instruction"]);
    await officeVerifyDocumentsForTest(serviceClient, applicantId, [documents.infection_protection_instruction], officeUserId);
    await linkToZvoove(serviceClient, applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });

    await workflowCard.getByRole("button", { name: "Exportbereit markieren" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Exportbereit markieren" }).click();

    await expect(workflowCard.getByText("Exportbereit", { exact: true })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "An zvoove übertragen" })).toBeVisible();

    // A verified, not yet transferred document reads Geprüft; missing ones keep their state.
    await expect(documentRow(page, "Infektionsschutz").getByText("Geprüft")).toBeVisible();
    for (const label of ["Aufenthaltstitel", "Arbeitserlaubnis"]) {
      await expect(documentRow(page, label).getByText("Nicht hochgeladen")).toBeVisible();
    }
    // No later-document action for an applicant that has not been exported yet.
    await expect(page.getByRole("button", { name: TRANSFER_BUTTON })).toHaveCount(0);

    const { data: workflow } = await serviceClient.from("applicant_office_workflow").select("status").eq("applicant_id", applicantId).single();
    expect(workflow!.status).toBe("export_ready");
  });

  test("verified + rejected + missing: Office sees each state separately and one later-document action; the click reaches the documents-only path and changes no evidence when Zvoove is unreachable", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicantId, documents, officeUserId } = await submittedApplicant(serviceClient, tracker, [
      "infection_protection_instruction",
      "residence_permit",
    ]);
    await officeVerifyDocumentsForTest(serviceClient, applicantId, [documents.infection_protection_instruction], officeUserId);
    expectRpcSuccess(
      await serviceClient.rpc("office_reject_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: documents.residence_permit,
        p_office_user_id: officeUserId,
        p_rejection_reason: "Bild ist unleserlich",
        p_office_branch: "Mannheim",
      }),
    );
    await markExportReady(serviceClient, applicantId, officeUserId);
    await linkToZvoove(serviceClient, applicantId);
    await recordFullExport(serviceClient, applicantId, officeUserId, []);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("Exportiert", { exact: true })).toBeVisible();
    // The applicant-level action is gone; the later-document action is the only transfer action.
    await expect(workflowCard.getByRole("button", { name: "An zvoove übertragen" })).toHaveCount(0);

    await expect(documentRow(page, "Infektionsschutz").getByText("Geprüft")).toBeVisible();
    await expect(documentRow(page, "Aufenthaltstitel").getByText("Abgelehnt")).toBeVisible();
    await expect(documentRow(page, "Arbeitserlaubnis").getByText("Nicht hochgeladen")).toBeVisible();
    await expect(page.getByRole("button", { name: TRANSFER_BUTTON })).toHaveCount(1);

    // Zvoove cannot be reached (empty API key): the action must fail closed, say so, and leave every state alone.
    await page.getByRole("button", { name: TRANSFER_BUTTON }).click();
    await expect(page.getByText(/unerwarteter Fehler aufgetreten/)).toBeVisible();
    await expect(documentRow(page, "Infektionsschutz").getByText("Geprüft")).toBeVisible();
    await expect(page.getByRole("button", { name: TRANSFER_BUTTON })).toBeVisible();

    const { rows: attempts } = await dbPool.query(
      `select scope, status, attempted_fields from public.applicant_zvoove_export_attempts where applicant_id = $1 order by created_at`,
      [applicantId],
    );
    expect(attempts.map((a) => a.scope)).toEqual(["full", "documents_only"]);
    expect(attempts[1].status).toBe("failed");
    expect(attempts[1].attempted_fields).toEqual([]);

    const { rows: evidence } = await dbPool.query(
      `select id from public.applicant_zvoove_document_exports where applicant_document_id = any($1::uuid[])`,
      [Object.values(documents)],
    );
    expect(evidence).toHaveLength(0);

    const { rows: workflow } = await dbPool.query(`select status from public.applicant_office_workflow where applicant_id = $1`, [applicantId]);
    expect(workflow[0].status).toBe("exported");
    const { rows: link } = await dbPool.query(`select export_claim_token from public.zvoove_links where applicant_id = $1`, [applicantId]);
    expect(link[0].export_claim_token).toBeNull();

    // The attempt is visible in Exportverlauf as a document transfer, distinct from the applicant transfer.
    await page.getByRole("button", { name: "Exportverlauf" }).click();
    await expect(page.getByText(/Dokumentenübertragung/)).toBeVisible();
    await expect(page.getByText(/Bewerberübertragung/)).toBeVisible();
  });

  test("a document verified after the applicant was exported becomes transferable on its own; already transferred and blocked documents are not offered again", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const { applicantId, documents, officeUserId } = await submittedApplicant(serviceClient, tracker, [
      "infection_protection_instruction",
      "residence_permit",
      "work_permit",
    ]);
    await officeVerifyDocumentsForTest(
      serviceClient,
      applicantId,
      [documents.infection_protection_instruction, documents.work_permit],
      officeUserId,
    );
    await markExportReady(serviceClient, applicantId, officeUserId);
    await linkToZvoove(serviceClient, applicantId);
    // Full export: the Belehrung was transferred; the Arbeitserlaubnis needs manual review (ambiguous write).
    await recordFullExport(serviceClient, applicantId, officeUserId, [
      { documentId: documents.infection_protection_instruction, status: "success", route: "GB" },
      { documentId: documents.work_permit, status: "reconciliation_required", route: "AE" },
    ]);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    // Profile transfer succeeded although a document needs attention: the applicant is exported.
    await expect(workflowCard.getByText("Exportiert", { exact: true })).toBeVisible();

    // Exported: the row's single status is Exportiert, no longer Geprüft.
    await expect(documentRow(page, "Infektionsschutz").getByText("Exportiert")).toBeVisible();
    await expect(documentRow(page, "Infektionsschutz").getByText("Geprüft")).toHaveCount(0);
    await expect(documentRow(page, "Arbeitserlaubnis").getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeVisible();
    // The uploaded, unreviewed Aufenthaltstitel is not something that should have been transferred.
    await expect(documentRow(page, "Aufenthaltstitel").getByText("Hochgeladen")).toBeVisible();
    // Nothing is transferable yet: exported and blocked documents are never offered.
    await expect(page.getByRole("button", { name: TRANSFER_BUTTON })).toHaveCount(0);

    // Office verifies the newly uploaded document — the action appears at once, without a reload.
    await documentRow(page, "Aufenthaltstitel").getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(documentRow(page, "Aufenthaltstitel").getByText("Geprüft")).toBeVisible();
    await expect(page.getByRole("button", { name: TRANSFER_BUTTON })).toHaveCount(1);
    // Still exactly one action, and the applicant-level button did not come back.
    await expect(page.getByRole("button", { name: /an zvoove übertragen/i })).toHaveCount(1);
  });

  test("an uncertain transfer under 10 minutes old disables 'Datei fehlt in zvoove' and explains the wait; the search stays available", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const { applicantId, documents, officeUserId } = await submittedApplicant(serviceClient, tracker, ["work_permit"]);
    await officeVerifyDocumentsForTest(serviceClient, applicantId, [documents.work_permit], officeUserId);
    await markExportReady(serviceClient, applicantId, officeUserId);
    await linkToZvoove(serviceClient, applicantId);
    await recordFullExport(serviceClient, applicantId, officeUserId, [
      { documentId: documents.work_permit, status: "reconciliation_required", route: "AE" },
    ]);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    await expect(documentRow(page, "Arbeitserlaubnis").getByText("Zvoove-Übertragung unklar – Abgleich erforderlich")).toBeVisible();
    const wait = page.getByTestId("reconciliation-wait");
    await expect(wait).toContainText("Übertragung unklar seit");
    await expect(wait).toContainText("frühestens ab");
    await expect(wait).toContainText("verbleibend");
    await expect(page.getByRole("button", { name: "Datei fehlt in zvoove" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Mit zvoove abgleichen" })).toBeEnabled();
  });

  test("once the uncertain transfer is older than 10 minutes, 'Datei fehlt in zvoove' is offered (not clicked: it would read Zvoove)", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicantId, documents, officeUserId } = await submittedApplicant(serviceClient, tracker, ["work_permit"]);
    await officeVerifyDocumentsForTest(serviceClient, applicantId, [documents.work_permit], officeUserId);
    await markExportReady(serviceClient, applicantId, officeUserId);
    await linkToZvoove(serviceClient, applicantId);
    await recordFullExport(serviceClient, applicantId, officeUserId, [
      { documentId: documents.work_permit, status: "reconciliation_required", route: "AE" },
    ]);
    await dbPool.query(
      `update public.applicant_zvoove_document_exports set created_at = now() - interval '11 minutes' where applicant_document_id = $1`,
      [documents.work_permit],
    );

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    await expect(page.getByTestId("reconciliation-wait")).toContainText("Die Wartezeit ist abgelaufen.");
    await expect(page.getByRole("button", { name: "Datei fehlt in zvoove" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Mit zvoove abgleichen" })).toBeEnabled();
  });

  test("another branch's applicant is not reachable, so no transfer action can be triggered for it", async ({ page, serviceClient, dbPool, tracker }) => {
    // A Hannover applicant (the shared Office test account belongs to Mannheim), already exported.
    const { applicantId, officeUserId } = await submittedApplicant(serviceClient, tracker, ["infection_protection_instruction"], "Hannover");
    expectRpcSuccess(
      await serviceClient.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_clarification_reason: null,
        p_office_branch: "Hannover",
      }),
    );
    await dbPool.query("update public.applicant_office_workflow set status = 'exported' where applicant_id = $1", [applicantId]);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    // Rendered not-found UI (Next streams it as HTTP 200 here, like the other not-found specs).
    await expect(page.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
    await expect(page.getByRole("button", { name: /an zvoove übertragen/i })).toHaveCount(0);

    // Nothing was claimed or attempted on the foreign applicant. (The claim RPC's own branch refusal for both
    // scopes, against a linked applicant, is covered by the database integration tests.)
    const { rows } = await dbPool.query(`select count(*)::int as n from public.applicant_zvoove_export_attempts where applicant_id = $1`, [applicantId]);
    expect(rows[0].n).toBe(0);
  });
});
