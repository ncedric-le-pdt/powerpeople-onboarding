import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, completeEuApplicantProfile } from "../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";

// Ticket 5.13.5: the Office dashboard operational overview at /office.
// office_get_dashboard_summary aggregates *globally* (no scoping
// parameter, by design — see the migration's own header comment), so
// unlike other Office E2E specs this file never asserts exact KPI
// counts or exact section lengths — only that this test's own,
// uniquely-named synthetic applicants appear in the correct section
// with correct relative ordering, which is robust regardless of
// whatever else is concurrently in the shared local database.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office dashboard overview", () => {
  // Same shared-account contention as every other Office E2E spec —
  // serial execution for the same documented reason.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visitor cannot reach /office", async ({ page }) => {
    await page.goto("/office");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("dashboard reflects seeded workflow states, attention rules, ordering, and export-ready display", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2edash${randomUUID().slice(0, 8)}`;

    // last_changed_by has a real FK into auth.users — the shared test
    // Office account Playwright's own global-setup provisions is the
    // only real Auth user guaranteed to exist locally.
    const {
      data: { users: officeUsers },
    } = await serviceClient.auth.admin.listUsers();
    const officeUserId = officeUsers.find((u) => u.email === OFFICE_EMAIL)!.id;

    async function submittedApplicant(firstName: string): Promise<string> {
      const { applicantId } = await createSyntheticApplicant(serviceClient, {
        email: `${marker}-${firstName.toLowerCase()}@example.invalid`,
      });
      tracker.track(applicantId);
      await completeEuApplicantProfile(serviceClient, applicantId);
      await serviceClient.rpc("update_personal_data", {
        p_applicant_id: applicantId,
        p_first_name: `${marker}${firstName}`,
        p_last_name: "Test",
        p_date_of_birth: "1990-05-15",
        p_place_of_birth: "Berlin",
        p_country_of_birth: "Deutschland",
        p_nationality: "Deutschland",
        p_gender: "Männlich",
        p_marital_status: "Ledig",
      });
      const { error } = await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      });
      expect(error).toBeNull();
      return applicantId;
    }

    async function transition(applicantId: string, targetStatus: string, clarificationReason: string | null = null) {
      const { error } = await serviceClient.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: targetStatus,
        p_office_user_id: officeUserId,
        p_clarification_reason: clarificationReason,
      });
      expect(error).toBeNull();
    }

    // Six distinct scenarios, created in a deliberate order so
    // recently_submitted's ordering can be checked meaningfully.
    await submittedApplicant("Submitted");
    const inReviewId = await submittedApplicant("InReview");
    await transition(inReviewId, "in_review");

    const clarificationId = await submittedApplicant("Clarification");
    await transition(clarificationId, "in_review");
    await transition(clarificationId, "clarification_required", "Bitte aktuellen Ausweis nachreichen");

    const correctedId = await submittedApplicant("Corrected");
    await transition(correctedId, "in_review");
    await transition(correctedId, "clarification_required", "x");
    await transition(correctedId, "applicant_corrected");

    const exportReadyId = await submittedApplicant("ExportReady");
    await transition(exportReadyId, "in_review");
    await transition(exportReadyId, "approved");
    await transition(exportReadyId, "export_ready");

    // A still in_progress applicant with a rejected identity_document —
    // document_rejected attention does not require 'submitted' (see the
    // migration's own comment). Two separate applicants are needed here
    // (not one applicant reused across both steps): rejecting and then
    // immediately replacing the *same* document on one applicant would
    // supersede it before the "still current" assertion ever runs.
    async function applicantWithRejectedDocument(firstName: string): Promise<{ applicantId: string; documentId: string; requirementId: string }> {
      const { applicantId } = await createSyntheticApplicant(serviceClient, {
        email: `${marker}-${firstName.toLowerCase()}@example.invalid`,
      });
      tracker.track(applicantId);
      await completeEuApplicantProfile(serviceClient, applicantId);
      await serviceClient.rpc("update_personal_data", {
        p_applicant_id: applicantId,
        p_first_name: `${marker}${firstName}`,
        p_last_name: "Test",
        p_date_of_birth: "1990-05-15",
        p_place_of_birth: "Berlin",
        p_country_of_birth: "Deutschland",
        p_nationality: "Deutschland",
        p_gender: "Männlich",
        p_marital_status: "Ledig",
      });

      const { data: reqs } = await serviceClient
        .from("applicant_document_requirements")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "identity_document");
      const requirementId = reqs![0].id as string;

      const fixture = tinyPngFixture();
      const { data: prepData, error: prepError } = await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      });
      expect(prepError).toBeNull();
      const prep = prepData![0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(serviceClient, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      const { error: confirmError } = await serviceClient.rpc("confirm_document_upload", {
        p_applicant_id: applicantId,
        p_document_id: prep.document_id,
      });
      expect(confirmError).toBeNull();

      const { error: rejectError } = await serviceClient.rpc("office_reject_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: prep.document_id,
        p_office_user_id: officeUserId,
        p_rejection_reason: "Bild ist unscharf",
      });
      expect(rejectError).toBeNull();

      return { applicantId, documentId: prep.document_id, requirementId };
    }

    // Stays rejected — must appear in attention_items.
    await applicantWithRejectedDocument("RejectedDoc");

    // Rejected, then replaced — the replacement supersedes it, so it
    // must stop appearing in attention_items.
    const {
      applicantId: supersededDocApplicantId,
      documentId: supersededDocumentId,
      requirementId: supersededRequirementId,
    } = await applicantWithRejectedDocument("SupersededDoc");
    const replacementFixture = tinyPngFixture();
    const { data: replacementPrepData, error: replacementPrepError } = await serviceClient.rpc(
      "prepare_document_upload",
      {
        p_applicant_id: supersededDocApplicantId,
        p_requirement_id: supersededRequirementId,
        p_original_filename: replacementFixture.filename,
        p_mime_type: replacementFixture.mimeType,
        p_file_size: replacementFixture.fileSize,
        p_replaced_document_id: supersededDocumentId,
      },
    );
    expect(replacementPrepError).toBeNull();
    const replacementPrep = replacementPrepData![0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, replacementPrep.storage_path);
    tracker.trackStoragePath(replacementPrep.storage_path);
    const { error: replaceError } = await serviceClient.rpc("confirm_document_replacement", {
      p_applicant_id: supersededDocApplicantId,
      p_new_document_id: replacementPrep.document_id,
      p_replaced_document_id: supersededDocumentId,
    });
    expect(replaceError).toBeNull();

    await loginOffice(page);
    await page.goto("/office");

    // 1-2. KPI cards render with their German labels (not asserting
    // exact counts — see this file's own header comment). Scoped by
    // href, not role name text: "Eingereicht"/"In Prüfung" etc. also
    // appear as workflow-status badge text elsewhere on the page.
    await expect(page.locator('a[href="/office/applicants?workflowStatus=submitted"]')).toBeVisible();
    await expect(page.locator('a[href="/office/applicants?workflowStatus=in_review"]')).toBeVisible();

    // 3. clarification_required appears in Benötigt Aufmerksamkeit with its
    // reason. Sections are scoped by their exact heading, not hasText
    // substring matching — a section's hasText matches its *entire*
    // rendered text, and "Exportbereit"/status-badge labels appearing
    // inside another section's rows would otherwise make more than one
    // section match the same substring filter.
    function sectionByHeading(heading: string) {
      return page.locator("section").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
    }
    const attentionSection = sectionByHeading("Benötigt Aufmerksamkeit");
    await expect(attentionSection.getByText(`${marker}Clarification Test`)).toBeVisible();
    await expect(attentionSection.getByText("Bitte aktuellen Ausweis nachreichen")).toBeVisible();

    // 4. applicant_corrected appears in attention.
    await expect(attentionSection.getByText(`${marker}Corrected Test`)).toBeVisible();

    // A freshly submitted (not yet in_review) applicant also needs attention.
    await expect(attentionSection.getByText(`${marker}Submitted Test`)).toBeVisible();

    // 5. The current rejected document appears in attention, with its reason.
    await expect(attentionSection.getByText(`${marker}RejectedDoc Test`)).toBeVisible();
    await expect(attentionSection.getByText("Bild ist unscharf")).toBeVisible();

    // in_review alone is not an attention reason.
    await expect(attentionSection.getByText(`${marker}InReview Test`)).toHaveCount(0);

    // 6. The superseded rejected document's applicant never appears
    // anywhere on the dashboard (still in_progress — not submitted, so
    // not in recently_submitted either; and excluded from attention
    // once superseded).
    await expect(page.getByText(`${marker}SupersededDoc Test`)).toHaveCount(0);

    // 7. Zuletzt eingereicht: all five submitted applicants appear,
    // most recently submitted first.
    const recentSection = sectionByHeading("Zuletzt eingereicht");
    await expect(recentSection.getByText(`${marker}ExportReady Test`)).toBeVisible();
    await expect(recentSection.getByText(`${marker}Submitted Test`)).toBeVisible();
    const recentText = await recentSection.innerText();
    // ExportReady was submitted last chronologically (created after
    // Submitted) — its name must appear before Submitted's in the
    // most-recent-first list.
    expect(recentText.indexOf(`${marker}ExportReady`)).toBeLessThan(recentText.indexOf(`${marker}Submitted`));

    // 8. Exportbereit shows the export_ready applicant.
    const exportSection = sectionByHeading("Exportbereit");
    await expect(exportSection.getByText(`${marker}ExportReady Test`)).toBeVisible();
    await expect(exportSection.getByText(`${marker}Submitted Test`)).toHaveCount(0);

    // 9. Clicking an attention item opens the correct applicant detail page.
    await attentionSection.getByText(`${marker}Clarification Test`).click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${clarificationId}$`));
    await expect(page.getByRole("heading", { name: `${marker}Clarification Test` })).toBeVisible();
  });

  test("a KPI card link filters the applicant list to that exact workflow status", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2edashkpi${randomUUID().slice(0, 8)}`;
    const {
      data: { users: officeUsers },
    } = await serviceClient.auth.admin.listUsers();
    const officeUserId = officeUsers.find((u) => u.email === OFFICE_EMAIL)!.id;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId);
    await serviceClient.rpc("update_personal_data", {
      p_applicant_id: applicantId,
      p_first_name: marker,
      p_last_name: "KpiTest",
      p_date_of_birth: "1990-05-15",
      p_place_of_birth: "Berlin",
      p_country_of_birth: "Deutschland",
      p_nationality: "Deutschland",
      p_gender: "Männlich",
      p_marital_status: "Ledig",
    });
    const { error: submitError } = await serviceClient.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: "v1",
    });
    expect(submitError).toBeNull();
    const { error: transitionError } = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: "in_review",
      p_office_user_id: officeUserId,
    });
    expect(transitionError).toBeNull();

    await loginOffice(page);
    await page.goto("/office");

    await page.locator('a[href="/office/applicants?workflowStatus=in_review"]').click();
    await expect(page).toHaveURL(/\/office\/applicants\?workflowStatus=in_review/);
    await expect(page.getByText(`${marker} KpiTest`)).toBeVisible();
    await expect(page.getByLabel("Prüfstatus")).toHaveValue("in_review");
  });
});
