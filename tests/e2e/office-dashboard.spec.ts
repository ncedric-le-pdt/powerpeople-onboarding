import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, completeEuApplicantProfile, verifyRequiredDocumentsForTest } from "../helpers/applicant-fixtures";
import { setApplicantWorkflowExportedForTest } from "../helpers/database";

// The Office dashboard operational overview at /office.
// office_get_dashboard_summary now requires p_office_branch (branch/
// Standort access-control ticket) — every applicant this file creates
// is Mannheim, matching the shared test Office account's own branch.
// Aside from that scoping, this file still never asserts exact KPI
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

  test("dashboard shows exactly three KPI cards, groups In Nachreichung across two statuses, and reflects Neu eingereicht / Exportbereit / Exportiert", async ({
    page,
    serviceClient,
    dbPool,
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

    // Ticket T11: office_transition_applicant_workflow now blocks
    // export_ready unless every required document is current + verified
    // — only the two applicants below that actually reach export_ready
    // need one; document upload/confirm requires applicants.status =
    // 'in_progress', so this must happen before submit_applicant_onboarding.
    async function submittedApplicant(firstName: string, withRequiredDocuments = false): Promise<string> {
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
        p_branch: "Mannheim",
      });
      if (withRequiredDocuments) {
        await verifyRequiredDocumentsForTest(serviceClient, applicantId, officeUserId, tracker);
      }
      const { error } = await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: withRequiredDocuments,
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
        p_office_branch: "Mannheim",
      });
      expect(error).toBeNull();
    }

    // Distinct scenarios, created in a deliberate order so
    // recently_submitted's ordering can be checked meaningfully.
    const missingInfoId = await submittedApplicant("MissingInfo");
    await transition(missingInfoId, "missing_info_requested", "Bitte aktuelle Steuer-ID nachreichen");

    const suppliedId = await submittedApplicant("Supplied");
    await transition(suppliedId, "missing_info_requested", "x");
    await transition(suppliedId, "supplied");

    const exportReadyId = await submittedApplicant("ExportReady", true);
    await transition(exportReadyId, "export_ready");

    const exportedId = await submittedApplicant("Exported", true);
    await transition(exportedId, "export_ready");
    // Ticket T9.4: the ZIP export RPC no longer transitions workflow
    // status (only a confirmed Zvoove export does, which this dashboard
    // test has no need to actually perform) — reach 'exported' directly
    // via the dedicated test-only helper instead.
    await setApplicantWorkflowExportedForTest(dbPool, exportedId);

    await loginOffice(page);
    await page.goto("/office");

    // Exactly three KPI cards: Neu, In Nachreichung, Exportbereit — the
    // separate Nachgereicht card is gone. Scoped by href, not role name
    // text: "In Nachreichung"/"Exportbereit" etc. also appear as
    // workflow-status badge text on rows elsewhere on the page, so a
    // role-name regex alone would match more than one link.
    await expect(page.locator('a[href="/office/applicants?workflowStatus=new"]')).toBeVisible();
    await expect(
      page.locator('a[href="/office/applicants?workflowStatus=missing_info_requested%2Csupplied"]'),
    ).toBeVisible();
    await expect(page.locator('a[href="/office/applicants?workflowStatus=export_ready"]')).toBeVisible();
    // No standalone "Nachgereicht" KPI card exists (its count is folded
    // into the In Nachreichung card above) — checked by asserting no
    // *link* is labeled that, not by asserting the text never appears
    // anywhere on the page: a supplied applicant's own status badge in
    // Neu eingereicht legitimately still reads "Nachgereicht".
    await expect(page.getByRole("link", { name: "Nachgereicht", exact: true })).toHaveCount(0);

    function sectionByHeading(heading: string) {
      return page.locator("section").filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
    }

    // Neu eingereicht: both recently-submitted applicants appear, most
    // recently submitted first.
    const recentSection = sectionByHeading("Neu eingereicht");
    await expect(recentSection.getByText(`${marker}ExportReady Test`)).toBeVisible();
    await expect(recentSection.getByText(`${marker}MissingInfo Test`)).toBeVisible();
    const recentText = await recentSection.innerText();
    expect(recentText.indexOf(`${marker}ExportReady`)).toBeLessThan(recentText.indexOf(`${marker}MissingInfo`));

    // Exportbereit shows only the still-export_ready applicant — the
    // already-exported one has moved on.
    const exportSection = sectionByHeading("Exportbereit");
    await expect(exportSection.getByText(`${marker}ExportReady Test`)).toBeVisible();
    await expect(exportSection.getByText(`${marker}Exported Test`)).toHaveCount(0);

    // Exportiert shows the exported applicant, and only that one.
    const exportedSection = sectionByHeading("Exportiert");
    await expect(exportedSection.getByText(`${marker}Exported Test`)).toBeVisible();
    await expect(exportedSection.getByText(`${marker}ExportReady Test`)).toHaveCount(0);

    // Clicking an item in Neu eingereicht opens the correct applicant
    // detail page.
    await recentSection.getByText(`${marker}MissingInfo Test`).click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${missingInfoId}\\?from=dashboard-recent&`));
    await expect(page.getByRole("heading", { name: `${marker}MissingInfo Test` })).toBeVisible();
  });

  test("the In Nachreichung KPI card filters the applicant list to both missing_info_requested and supplied, distinguished by badge", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2edashkpi${randomUUID().slice(0, 8)}`;
    const {
      data: { users: officeUsers },
    } = await serviceClient.auth.admin.listUsers();
    const officeUserId = officeUsers.find((u) => u.email === OFFICE_EMAIL)!.id;

    async function seed(firstName: string): Promise<string> {
      const { applicantId } = await createSyntheticApplicant(serviceClient, {
        email: `${marker}-${firstName.toLowerCase()}@example.invalid`,
      });
      tracker.track(applicantId);
      await completeEuApplicantProfile(serviceClient, applicantId);
      await serviceClient.rpc("update_personal_data", {
        p_applicant_id: applicantId,
        p_first_name: `${marker}${firstName}`,
        p_last_name: "KpiTest",
        p_date_of_birth: "1990-05-15",
        p_place_of_birth: "Berlin",
        p_country_of_birth: "Deutschland",
        p_nationality: "Deutschland",
        p_gender: "Männlich",
        p_marital_status: "Ledig",
        p_branch: "Mannheim",
      });
      const { error: submitError } = await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      });
      expect(submitError).toBeNull();
      return applicantId;
    }

    const missingInfoId = await seed("MissingInfo");
    const { error: t1 } = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: missingInfoId,
      p_target_status: "missing_info_requested",
      p_office_user_id: officeUserId,
      p_clarification_reason: "x",
      p_office_branch: "Mannheim",
    });
    expect(t1).toBeNull();

    const suppliedId = await seed("Supplied");
    const { error: t2 } = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: suppliedId,
      p_target_status: "missing_info_requested",
      p_office_user_id: officeUserId,
      p_clarification_reason: "x",
      p_office_branch: "Mannheim",
    });
    expect(t2).toBeNull();
    const { error: t3 } = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: suppliedId,
      p_target_status: "supplied",
      p_office_user_id: officeUserId,
      p_office_branch: "Mannheim",
    });
    expect(t3).toBeNull();

    await loginOffice(page);
    await page.goto("/office");

    // Scoped by href, not role name text: "In Nachreichung" also appears
    // as a workflow-status badge on rows in the Neu eingereicht section.
    await page.locator('a[href="/office/applicants?workflowStatus=missing_info_requested%2Csupplied"]').click();
    await expect(page).toHaveURL(/\/office\/applicants\?workflowStatus=missing_info_requested%2Csupplied/);

    await expect(page.getByText(`${marker}MissingInfo KpiTest`)).toBeVisible();
    await expect(page.getByText(`${marker}Supplied KpiTest`)).toBeVisible();

    // Both statuses land on the same combined view, but stay visually
    // distinguishable — different label, different color badge.
    const missingInfoRow = page.getByRole("row", { name: new RegExp(`${marker}MissingInfo KpiTest`) });
    const suppliedRow = page.getByRole("row", { name: new RegExp(`${marker}Supplied KpiTest`) });
    await expect(missingInfoRow.getByText("In Nachreichung", { exact: true })).toBeVisible();
    await expect(suppliedRow.getByText("Nachgereicht", { exact: true })).toBeVisible();
  });
});
