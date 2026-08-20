import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  createSyntheticApplicant,
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmployment,
  saveValidBankDetails,
  saveValidAdditionalInfo,
} from "../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";
import { expectRpcSuccess } from "../helpers/rpc";

// Batch Export + Export History: the Office applicant list's checkbox
// selection, the "N Bewerber exportieren" batch button, and the
// Exportverlauf dialog on the applicant detail page. Applicants are
// driven straight to export_ready via the real backend RPCs, exactly
// like tests/e2e/office-export.spec.ts already does for the single-
// export flow — this spec focuses on the batch UI/download/history path
// itself, not re-proving eligibility transitions those specs already
// cover.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Batch Export + Export History", () => {
  // Same shared-account contention as every other Office E2E spec.
  test.describe.configure({ mode: "serial" });

  /**
   * Builds an EU applicant's profile through document-requirement
   * seeding — everything a real applicant would have done *before*
   * submitting — using the individual saveValid* step helpers (not
   * completeEuApplicantProfile, which hardcodes its own fixed name) so
   * each applicant in a batch gets its own name for row/folder-name
   * assertions. Deliberately stops short of submitting: document
   * upload (prepare_document_upload) is only valid pre-submission, so
   * any test that needs to attach a document must do so between this
   * and submitAndMarkExportReady below — same ordering
   * tests/e2e/office-export.spec.ts's own exportReadyApplicantWithDocument
   * already follows.
   */
  async function buildApplicantUpToDocuments(
    serviceClient: Parameters<typeof createSyntheticApplicant>[0],
    marker: string,
    suffix: string,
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
    expectRpcSuccess(await saveValidEmployment(serviceClient, applicantId, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId));
    expectRpcSuccess(
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }),
    );

    return { applicantId, firstName, lastName };
  }

  async function submitAndMarkExportReady(
    serviceClient: Parameters<typeof createSyntheticApplicant>[0],
    applicantId: string,
  ): Promise<void> {
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );

    const officeUsers = await serviceClient.from("office_users").select("id").limit(1).single();
    expectRpcSuccess(
      await serviceClient.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUsers.data!.id,
        p_clarification_reason: null,
      }),
    );
  }

  /** Drives an EU applicant all the way to export_ready via real RPCs, with no document attached. */
  async function exportReadyApplicant(
    serviceClient: Parameters<typeof createSyntheticApplicant>[0],
    marker: string,
    suffix: string,
  ): Promise<{ applicantId: string; firstName: string; lastName: string }> {
    const applicant = await buildApplicantUpToDocuments(serviceClient, marker, suffix);
    await submitAndMarkExportReady(serviceClient, applicant.applicantId);
    return applicant;
  }

  test("select two export-ready applicants, run a batch export, and verify the downloaded ZIP", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2obatch${randomUUID().slice(0, 6)}`;
    const first = await buildApplicantUpToDocuments(serviceClient, marker, "a");
    tracker.track(first.applicantId);

    // Give the first applicant one uploaded, verified document — while
    // still pre-submission, per prepare_document_upload's own
    // requirement — so the downloaded ZIP's per-applicant Dokumente/
    // folder can be asserted for real, not just inferred from
    // unit-level coverage.
    const fixture = tinyPngFixture();
    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", first.applicantId)
      .eq("document_type", "identity_document");
    const requirementId = reqs![0].id as string;
    const prep = expectRpcSuccess(
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: first.applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "e2e-batch-identity.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, prep.storage_path);
    expectRpcSuccess(
      await serviceClient.rpc("confirm_document_upload", {
        p_applicant_id: first.applicantId,
        p_document_id: prep.document_id,
      }),
    );
    await submitAndMarkExportReady(serviceClient, first.applicantId);

    const second = await exportReadyApplicant(serviceClient, marker, "b");
    tracker.track(second.applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const firstRow = page.getByRole("row", { name: new RegExp(`${first.firstName} ${first.lastName}`) });
    const secondRow = page.getByRole("row", { name: new RegExp(`${second.firstName} ${second.lastName}`) });
    await expect(firstRow).toBeVisible();
    await expect(secondRow).toBeVisible();

    await firstRow.getByRole("checkbox", { name: /für den Batch-Export auswählen/ }).check();
    await secondRow.getByRole("checkbox", { name: /für den Batch-Export auswählen/ }).check();

    const exportButton = page.getByRole("button", { name: "2 Bewerber exportieren" });
    await expect(exportButton).toBeEnabled();

    const [download] = await Promise.all([page.waitForEvent("download"), exportButton.click()]);

    expect(download.suggestedFilename()).toMatch(/^PowerPeople_Export_\d{4}-\d{2}-\d{2}_\d{4}\.zip$/);

    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const zipBytes = await readFile(downloadPath!);
    const zip = await JSZip.loadAsync(zipBytes);
    const fileNames = Object.keys(zip.files);

    expect(fileNames).toContain(`${first.firstName}_${first.lastName}/Dokumente/e2e-batch-identity.png`);
    expect(fileNames).toContain("Mitarbeiterdaten.xlsx");
    expect(fileNames.some((name) => name.endsWith(".pdf"))).toBe(false);

    const xlsxBuffer = Buffer.from(await zip.files["Mitarbeiterdaten.xlsx"].async("nodebuffer"));
    const workbook = new ExcelJS.Workbook();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- exceljs's transitive @types/node@14 conflicts with this project's @types/node@20 Buffer type at this exact API boundary.
    await workbook.xlsx.load(xlsxBuffer as any);
    expect(workbook.worksheets[0].rowCount).toBe(3); // header + 2 applicants
  });

  test("checkbox selection does not interfere with normal row navigation", async ({ page, serviceClient, tracker }) => {
    const marker = `e2obatchnav${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a");
    tracker.track(applicant.applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const row = page.getByRole("row", { name: new RegExp(`${applicant.firstName} ${applicant.lastName}`) });
    await row.getByRole("link", { name: new RegExp(`${applicant.firstName} ${applicant.lastName} öffnen`) }).click();

    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicant.applicantId}$`));
  });

  test("clicking a row's checkbox selects it without navigating away from the list", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2obatchcb${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a");
    tracker.track(applicant.applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const row = page.getByRole("row", { name: new RegExp(`${applicant.firstName} ${applicant.lastName}`) });
    await row.getByRole("checkbox", { name: /für den Batch-Export auswählen/ }).check();

    // Still on the list — the checkbox click never triggered the row's
    // own stretched-link navigation.
    await expect(page).toHaveURL(/\/office\/applicants(\?|$)/);
    await expect(page.getByRole("button", { name: "1 Bewerber exportieren" })).toBeEnabled();
  });

  test("a non-export_ready applicant has no selectable checkbox on the list", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2obatchineligible${randomUUID().slice(0, 6)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(serviceClient, applicantId, { firstName: `${marker}FN`, lastName: `${marker}LN` }),
    );
    // Left at 'in_progress' — not even submitted, definitely not export_ready.

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const row = page.getByRole("row", { name: new RegExp(`${marker}FN ${marker}LN`) });
    await expect(row).toBeVisible();
    const checkbox = row.getByRole("checkbox", { name: /nicht auswählbar/ });
    await expect(checkbox).toBeDisabled();
  });

  test("after a batch export, Exportverlauf on the applicant detail page shows the recorded history", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2obatchhist${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a");
    tracker.track(applicant.applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);

    const row = page.getByRole("row", { name: new RegExp(`${applicant.firstName} ${applicant.lastName}`) });
    await row.getByRole("checkbox", { name: /für den Batch-Export auswählen/ }).check();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "1 Bewerber exportieren" }).click(),
    ]);
    const downloadedFilename = download.suggestedFilename();

    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await page.getByRole("button", { name: "Exportverlauf" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(downloadedFilename)).toBeVisible();
    await expect(dialog.getByText("Version 1")).toBeVisible();
    // No raw UUID ever shown as the "erstellt von" value.
    await expect(dialog.getByText(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)).toHaveCount(0);
  });

  test("Exportverlauf shows a clear empty state for an applicant with no export yet", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2obatchemptyhist${randomUUID().slice(0, 6)}`;
    const applicant = await exportReadyApplicant(serviceClient, marker, "a");
    tracker.track(applicant.applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await page.getByRole("button", { name: "Exportverlauf" }).click();

    await expect(page.getByText("Für diesen Bewerber wurde noch kein Export erstellt.")).toBeVisible();
  });
});
