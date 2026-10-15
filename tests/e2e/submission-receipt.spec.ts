import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  saveValidAdditionalInfo,
  saveValidAddress,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../helpers/applicant-fixtures";
import { setApplicantWorkflowExportedForTest } from "../helpers/database";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { CURRENT_FORM_CATALOG } from "@/lib/onboarding/form-catalog";

// EIN-02, end to end in a real browser: applicant submission -> immutable snapshot -> automatic PDF
// generation -> private storage -> Office display / open / download -> (Office export, see the note
// on the simulated state below) -> Lohn display / open / download of the SAME stored PDF.
//
// The Office-triggered Zvoove transfer itself cannot run in the browser suite (the E2E server has
// no Zvoove key by design, and the PE export is gated off until the tenant mapping is verified);
// it is covered against the real database with mocked Zvoove in
// tests/integration/database/receipt-zvoove-export.test.ts. Here the exported state that makes an
// applicant a Lohn work item is set the same way the existing Lohn / dashboard specs do.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const PASSWORD = "Receipt-E2E-Password-1!";
const lohnMannheim = generateSyntheticLohnEmail();
const lohnHannover = generateSyntheticLohnEmail();
const officeHannover = generateSyntheticOfficeEmail();

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function loginOffice(page: Page, email = OFFICE_EMAIL, password = OFFICE_PASSWORD): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(password);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function loginLohn(page: Page, email: string): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

async function submitThroughReview(page: Page, resumeTokenId: string) {
  await page.goto(`/onboarding/${resumeTokenId}/review`);
  for (const declaration of CURRENT_FORM_CATALOG.declarations.filter((d) => d.presented_when === "always")) {
    await page.getByRole("checkbox", { name: declaration.wording_plain }).check();
  }
  await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
  await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible({ timeout: 15_000 });
}

test.describe("Einreichungsnachweis (EIN-02)", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnMannheim, password: PASSWORD, fullName: "Lena Lohn" });
    await ensureTestLohnUser(serviceClient, { email: lohnHannover, password: PASSWORD, fullName: "Hanna Hannover", branch: "Hannover" });
    await ensureTestOfficeUser(serviceClient, { email: officeHannover, password: PASSWORD, fullName: "Hans Hannover", branch: "Hannover" });
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnMannheim);
    await deleteTestLohnUser(serviceClient, lohnHannover);
    await deleteTestOfficeUser(serviceClient, officeHannover);
  });

  test("submission -> automatic PDF -> private storage -> Office -> Lohn: one stored PDF for both", async ({
    page,
    browser,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    // ---- applicant submits through the real UI -------------------------------------------------
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    const id = applicant.applicantId;
    expectRpcSuccess(await saveValidPersonalData(serviceClient, id, { nationality: "Deutschland", firstName: "Zoë", lastName: "Łukasiewicz-E2E" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, id));
    expectRpcSuccess(await saveValidEmploymentV2(serviceClient, id, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, id, { iban: "DE89370400440532013000", taxId: "86095742719" }));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, id));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));

    await submitThroughReview(page, applicant.resumeTokenId);

    // The applicant is told nothing about a PDF and gets no link to one.
    await expect(page.getByText(/Einreichungsnachweis/i)).toHaveCount(0);
    expect(await page.locator('a[href*="receipt"]').count()).toBe(0);

    // ---- snapshot exists; the PDF is generated automatically after the response ---------------
    const snapshot = await dbPool.query("select id from public.applicant_submissions where applicant_id = $1", [id]);
    expect(snapshot.rows).toHaveLength(1);
    await expect
      .poll(async () => (await dbPool.query("select status from public.submission_receipts where applicant_id = $1", [id])).rows[0]?.status, {
        timeout: 45_000,
        intervals: [500, 1000, 2000],
      })
      .toBe("finalized");
    const receipt = (await dbPool.query("select * from public.submission_receipts where applicant_id = $1", [id])).rows[0];
    expect(receipt.submission_id).toBe(snapshot.rows[0].id);
    expect(receipt.generator_version).toBe("receipt-pdf/2");

    // Private storage: exactly one object, not reachable without credentials.
    const objects = await dbPool.query("select name from storage.objects where bucket_id = 'submission-receipts' and name like $1", [`${id}/%`]);
    expect(objects.rows.map((r: { name: string }) => r.name)).toEqual([receipt.storage_path]);
    const publicResponse = await page.request.get(`${process.env.TEST_SUPABASE_URL!}/storage/v1/object/public/submission-receipts/${receipt.storage_path}`);
    expect(publicResponse.ok()).toBe(false);

    // ---- Office: first row of Dokumente, open and download ------------------------------------
    const officePage = await (await browser.newContext()).newPage();
    await loginOffice(officePage);
    await officePage.goto(`/office/applicants/${id}`);
    const documents = officePage.getByRole("heading", { name: "Dokumente" }).locator("xpath=ancestor::section[1]");
    const firstRow = documents.getByRole("row").nth(1);
    await expect(firstRow).toHaveAttribute("data-testid", "submission-receipt-row");
    await expect(firstRow.getByTestId("submission-receipt-status")).toHaveText("Verfügbar");

    // Öffnen opens the authenticated route in a new tab (headless Chromium has no PDF viewer, so
    // the link target is asserted and the route itself is requested below).
    const openLink = firstRow.getByRole("link", { name: "Öffnen" });
    await expect(openLink).toHaveAttribute("href", `/office/applicants/${id}/receipt`);
    await expect(openLink).toHaveAttribute("target", "_blank");
    await expect(firstRow.getByRole("link", { name: "Herunterladen" })).toHaveAttribute("href", `/office/applicants/${id}/receipt?download=1`);

    const opened = await officePage.request.get(`/office/applicants/${id}/receipt`);
    expect(opened.status()).toBe(200);
    expect(opened.headers()["content-type"]).toBe("application/pdf");
    expect(opened.headers()["content-disposition"]).toMatch(/^inline; filename="Einreichungsnachweis_\d{4}-\d{2}-\d{2}\.pdf"$/);
    expect(opened.headers()["cache-control"]).toBe("private, no-store");
    const officeBytes = await opened.body();
    expect(officeBytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(sha256(officeBytes)).toBe(receipt.pdf_sha256);

    const download = await officePage.request.get(`/office/applicants/${id}/receipt?download=1`);
    expect(download.headers()["content-disposition"]).toMatch(/^attachment; /);
    expect(sha256(await download.body())).toBe(receipt.pdf_sha256);

    // Authorization: another branch's Office user, an unauthenticated caller and the applicant
    // herself cannot get it.
    const hannoverPage = await (await browser.newContext()).newPage();
    await loginOffice(hannoverPage, officeHannover, PASSWORD);
    expect((await hannoverPage.request.get(`/office/applicants/${id}/receipt`)).status()).toBe(404);
    const anonymous = await (await browser.newContext()).request.get(`${baseURL}/office/applicants/${id}/receipt`, { maxRedirects: 0 });
    expect([301, 302, 303, 307, 308, 401]).toContain(anonymous.status());
    expect(anonymous.headers()["content-type"] ?? "").not.toContain("application/pdf");
    const asApplicant = await context.request.get(`${baseURL}/office/applicants/${id}/receipt`, { maxRedirects: 0 });
    expect([301, 302, 303, 307, 308, 401]).toContain(asApplicant.status());

    // ---- Lohn: invisible until exported, then the same stored PDF ------------------------------
    const lohnPage = await (await browser.newContext()).newPage();
    await loginLohn(lohnPage, lohnMannheim);
    expect((await lohnPage.request.get(`/lohn/applicants/${id}/receipt`)).status()).toBe(404);

    await setApplicantWorkflowExportedForTest(dbPool, id);

    await lohnPage.goto(`/lohn/applicants/${id}`);
    const card = lohnPage.getByTestId("lohn-submission-receipt");
    await expect(card).toBeVisible();
    await expect(card.getByTestId("lohn-submission-receipt-status")).toHaveText("Verfügbar");
    await expect(card.getByRole("button")).toHaveCount(0); // read-only: nothing to decide or change
    const lohnResponse = await lohnPage.request.get(`/lohn/applicants/${id}/receipt`);
    expect(lohnResponse.status()).toBe(200);
    const lohnBytes = await lohnResponse.body();
    expect(sha256(lohnBytes)).toBe(receipt.pdf_sha256);
    expect(lohnBytes.equals(officeBytes)).toBe(true);
    const lohnDownload = await lohnPage.request.get(`/lohn/applicants/${id}/receipt?download=1`);
    expect(lohnDownload.headers()["content-disposition"]).toMatch(/^attachment; /);

    // Other branch's Lohn user and an Office session cannot read it through the Lohn route.
    const otherLohn = await (await browser.newContext()).newPage();
    await loginLohn(otherLohn, lohnHannover);
    expect((await otherLohn.request.get(`/lohn/applicants/${id}/receipt`)).status()).toBe(404);
    const officeOnLohn = await officePage.request.get(`/lohn/applicants/${id}/receipt`, { maxRedirects: 0 });
    expect([301, 302, 303, 307, 308, 401]).toContain(officeOnLohn.status());

    // No second copy, no applicant document: still one stored object and no new document rows.
    expect((await dbPool.query("select count(*)::int n from storage.objects where bucket_id = 'submission-receipts' and name like $1", [`${id}/%`])).rows[0].n).toBe(1);
    expect((await dbPool.query("select count(*)::int n from public.applicant_documents where applicant_id = $1", [id])).rows[0].n).toBe(0);
  });

  test("a receipt whose generation did not happen is shown as pending and Office can create it", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    // Submitted through the RPCs only, like a submission whose post-response generation never ran.
    const { createSubmittedApplicant } = await import("../helpers/receipt-fixtures");
    const { applicantId } = await createSubmittedApplicant(serviceClient, tracker);
    expect((await dbPool.query("select 1 from public.submission_receipts where applicant_id = $1", [applicantId])).rowCount).toBe(0);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    const row = page.getByTestId("submission-receipt-row");
    await expect(row.getByTestId("submission-receipt-status")).toHaveText("Wird erstellt");
    expect((await page.request.get(`/office/applicants/${applicantId}/receipt`)).status()).toBe(409);

    await row.getByRole("button", { name: "Jetzt erstellen" }).click();
    await expect(page.getByTestId("submission-receipt-status")).toHaveText("Verfügbar", { timeout: 30_000 });
    await expect(page.getByTestId("submission-receipt-row").getByRole("link", { name: "Öffnen" })).toBeVisible();
    expect((await page.request.get(`/office/applicants/${applicantId}/receipt`)).status()).toBe(200);
    expect((await dbPool.query("select count(*)::int n from public.submission_receipts where applicant_id = $1", [applicantId])).rows[0].n).toBe(1);
  });

  test("an applicant without evidence (submitted before the evidence model) shows no receipt row", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const { createSyntheticApplicant } = await import("../helpers/applicant-fixtures");
    const { applicantId } = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    await expect(page.getByRole("heading", { name: "Dokumente" })).toBeVisible();
    await expect(page.getByTestId("submission-receipt-row")).toHaveCount(0);
    expect((await page.request.get(`/office/applicants/${applicantId}/receipt`)).status()).toBe(409);
  });
});
