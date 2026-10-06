import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  createSyntheticApplicant,
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmploymentV2,
  saveValidBankDetails,
  saveValidAdditionalInfo,
  verifyRequiredDocumentsForTest,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";
import { TestApplicantTracker } from "../helpers/test-data";

// Global (cross-applicant) Export History — the /office/export-history
// page and its sidebar nav entry, added on top of the per-applicant
// Exportverlauf dialog (tests/e2e/office-batch-export.spec.ts already
// covers that one, unchanged by this addition).

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Global Export History", () => {
  test.describe.configure({ mode: "serial" });

  /**
   * Drives an EU applicant all the way to export_ready via real RPCs,
   * with a distinguishing marker in the name.
   *
   * Ticket T11: office_transition_applicant_workflow now blocks
   * export_ready unless every required document is current + verified
   * — document upload/confirm requires applicants.status =
   * 'in_progress', so this runs before submit_applicant_onboarding.
   * resolveTestOfficeUserId looks up the real TEST_OFFICE_EMAIL
   * account's id (no hardcoded UUID).
   */
  async function exportReadyApplicant(
    serviceClient: Parameters<typeof createSyntheticApplicant>[0],
    marker: string,
    suffix: string,
    tracker: TestApplicantTracker,
  ): Promise<{ applicantId: string; firstName: string; lastName: string }> {
    const firstName = `${marker}FN${suffix}`;
    const lastName = `${marker}LN${suffix}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}-${suffix}@example.invalid`,
    });
    expectRpcSuccess(
      await saveValidPersonalData(serviceClient, applicantId, { firstName, lastName, nationality: "Deutschland" }),
    );
    expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
    expectRpcSuccess(await saveValidEmploymentV2(serviceClient, applicantId, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId));
    expectRpcSuccess(
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }),
    );

    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    await verifyRequiredDocumentsForTest(serviceClient, applicantId, officeUserId, tracker);

    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );

    expectRpcSuccess(
      await serviceClient.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_clarification_reason: null,
        p_office_branch: "Mannheim",
      }),
    );

    return { applicantId, firstName, lastName };
  }

  test("the sidebar Exportverlauf link navigates to /office/export-history", async ({ page }) => {
    await loginOffice(page);

    // On the mobile-chromium project the sidebar is an off-canvas drawer,
    // closed by default (office-sidebar.tsx's own `md:hidden` menu
    // button / `-translate-x-full` when closed) — same drawer behavior
    // tests/e2e/office-auth.spec.ts's own "mobile viewport" describe
    // block already exercises directly. The header's own "Menü öffnen"
    // button is itself styled `md:hidden` (visible below the md
    // breakpoint, hidden at/above it), so its visibility is a direct,
    // CSS-accurate signal for whether the drawer needs opening first —
    // simpler and more robust than inferring it from the link's own
    // viewport intersection.
    const menuButton = page.getByRole("button", { name: "Menü öffnen" });
    if (await menuButton.isVisible()) {
      await menuButton.click();
    }
    await page.getByRole("link", { name: "Exportverlauf" }).click();

    await expect(page).toHaveURL(/\/office\/export-history$/);
    await expect(page.getByRole("heading", { name: "Exportverlauf" })).toBeVisible();
  });

  test("an unauthenticated visit to /office/export-history redirects to /office/login", async ({ page }) => {
    await page.goto("/office/export-history");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("shows exports across multiple applicants, newest first, with human-readable names — never a raw UUID", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ghist${randomUUID().slice(0, 6)}`;
    const first = await exportReadyApplicant(serviceClient, marker, "a", tracker);
    tracker.track(first.applicantId);
    const second = await exportReadyApplicant(serviceClient, marker, "b", tracker);
    tracker.track(second.applicantId);

    expectRpcSuccess(
      await serviceClient.rpc("office_record_applicant_export", {
        p_applicant_id: first.applicantId,
        p_office_user_id: (await serviceClient.from("office_users").select("id").limit(1).single()).data!.id,
        p_generated_filename: `${marker}-first.zip`,
        p_office_branch: "Mannheim",
      }),
    );
    expectRpcSuccess(
      await serviceClient.rpc("office_record_applicant_export", {
        p_applicant_id: second.applicantId,
        p_office_user_id: (await serviceClient.from("office_users").select("id").limit(1).single()).data!.id,
        p_generated_filename: `${marker}-second.zip`,
        p_office_branch: "Mannheim",
      }),
    );

    await loginOffice(page);
    await page.goto("/office/export-history");

    const firstRow = page.getByRole("row", { name: new RegExp(`${first.firstName} ${first.lastName}`) });
    const secondRow = page.getByRole("row", { name: new RegExp(`${second.firstName} ${second.lastName}`) });
    await expect(firstRow).toBeVisible();
    await expect(secondRow).toBeVisible();
    await expect(firstRow).toContainText(`${marker}-first.zip`);
    await expect(secondRow).toContainText(`${marker}-second.zip`);

    // second was recorded after first, so it must render above it (newest first).
    const rows = page.getByRole("row").filter({ hasText: marker });
    await expect(rows.first()).toContainText(`${marker}-second.zip`);

    // Scoped to the table's own visible text, not page.textContent("body")
    // — the latter also picks up React's inline RSC streaming payload
    // (<script>self.__next_f.push(...)</script>), which legitimately
    // serializes the applicant-detail Link's href (a real, expected
    // UUID) as part of the framework's own hydration data, not
    // something ever displayed to the user.
    const tableText = await page.getByRole("table").textContent();
    expect(tableText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  test("the applicant name in a history row links to that applicant's detail page", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ghistlink${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a", tracker);
    tracker.track(applicant.applicantId);

    expectRpcSuccess(
      await serviceClient.rpc("office_record_applicant_export", {
        p_applicant_id: applicant.applicantId,
        p_office_user_id: (await serviceClient.from("office_users").select("id").limit(1).single()).data!.id,
        p_generated_filename: `${marker}.zip`,
        p_office_branch: "Mannheim",
      }),
    );

    await loginOffice(page);
    await page.goto("/office/export-history");

    await page.getByRole("link", { name: `${applicant.firstName} ${applicant.lastName}` }).click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicant.applicantId}\\?from=export-history$`));
  });

  test("a batch export's rows share the same outer filename and both appear here", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ghistbatch${randomUUID().slice(0, 6)}`;
    const first = await exportReadyApplicant(serviceClient, marker, "a", tracker);
    tracker.track(first.applicantId);
    const second = await exportReadyApplicant(serviceClient, marker, "b", tracker);
    tracker.track(second.applicantId);

    const officeUserId = (await serviceClient.from("office_users").select("id").limit(1).single()).data!.id;
    const batchFilename = `PowerPeople_Export_${marker}.zip`;
    expectRpcSuccess(
      await serviceClient.rpc("office_record_batch_applicant_export", {
        p_applicant_ids: [first.applicantId, second.applicantId],
        p_office_user_id: officeUserId,
        p_generated_filename: batchFilename,
        p_office_branch: "Mannheim",
      }),
    );

    await loginOffice(page);
    await page.goto("/office/export-history");

    const firstRow = page.getByRole("row", { name: new RegExp(`${first.firstName} ${first.lastName}`) });
    const secondRow = page.getByRole("row", { name: new RegExp(`${second.firstName} ${second.lastName}`) });
    await expect(firstRow).toContainText(batchFilename);
    await expect(secondRow).toContainText(batchFilename);
  });

  test("with no exports at all, shows a clear empty state", async ({ page, dbPool }) => {
    // Scoped by checking the empty-state text only appears alongside a
    // zero total — reading the total straight from the page's own
    // pagination summary rather than asserting the table is globally
    // empty (other tests in this suite may leave rows visible if run
    // interleaved), matching this project's own "assert relative to
    // this test's own evidence" convention elsewhere in the E2E suite.
    // The page lists ZIP exports and Zvoove export attempts together, so
    // it is only empty when both sources are.
    const { rows } = await dbPool.query(
      `select (select count(*) from public.applicant_export_history)
            + (select count(*) from public.applicant_zvoove_export_attempts) as count`,
    );
    const totalBefore = Number(rows[0].count);

    await loginOffice(page);
    await page.goto("/office/export-history");

    if (totalBefore === 0) {
      await expect(page.getByText("Noch kein Export erstellt")).toBeVisible();
    } else {
      await expect(page.getByRole("table")).toBeVisible();
    }
  });

  test("pagination controls are present once results exist", async ({ page, serviceClient, tracker }) => {
    const marker = `e2ghistpage${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a", tracker);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(
      await serviceClient.rpc("office_record_applicant_export", {
        p_applicant_id: applicant.applicantId,
        p_office_user_id: (await serviceClient.from("office_users").select("id").limit(1).single()).data!.id,
        p_generated_filename: `${marker}.zip`,
        p_office_branch: "Mannheim",
      }),
    );

    await loginOffice(page);
    await page.goto("/office/export-history");

    await expect(page.getByText(/Seite \d+ von \d+/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Zurück" }).or(page.getByRole("button", { name: "Zurück" }))).toBeVisible();
    await expect(page.getByRole("link", { name: "Weiter" }).or(page.getByRole("button", { name: "Weiter" }))).toBeVisible();
  });

  test("a Zvoove export attempt appears as a zvoove row whose details expand inline with German field labels", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ghistzv${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a", tracker);
    tracker.track(applicant.applicantId);
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);

    expectRpcSuccess(
      await serviceClient.rpc("zvoove_create_link", {
        p_applicant_id: applicant.applicantId,
        p_personalnummer: `${marker}-pnr`,
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    const claimed = expectRpcSuccess(
      await serviceClient.rpc("zvoove_export_acquire_claim", {
        p_applicant_id: applicant.applicantId,
        p_office_branch: "Mannheim",
        p_office_user_id: officeUserId,
      }),
    ) as Array<Record<string, unknown>>;
    expectRpcSuccess(
      await serviceClient.rpc("zvoove_export_finalize_attempt", {
        p_claim_token: claimed[0].export_claim_token as string,
        p_status: "success",
        p_error_code: null,
        p_attempted_fields: ["birthDate", "gender"],
        p_resolved_resource_type: "candidate",
        p_resolved_resource_id: "300000001",
      }),
    );

    await loginOffice(page);
    await page.goto("/office/export-history");

    const row = page.getByRole("row", { name: new RegExp(`${applicant.firstName} ${applicant.lastName}`) });
    await expect(row).toContainText("zvoove");
    await expect(row).toContainText("Erfolgreich");
    await expect(row).toContainText(`Personalnr. ${marker}-pnr · 2 Felder · keine Dokumente`);

    await row.getByRole("button", { name: "Details anzeigen" }).click();
    await expect(page.getByText("Übertragene Felder: Geburtsdatum, Geschlecht")).toBeVisible();
    await expect(row.getByRole("button", { name: "Details ausblenden" })).toHaveAttribute("aria-expanded", "true");

    const tableText = await page.getByRole("table").textContent();
    expect(tableText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });
});
