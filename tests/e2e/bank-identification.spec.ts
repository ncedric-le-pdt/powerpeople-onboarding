import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { fillBankTaxStep } from "../helpers/e2e/forms";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";
import { createSubmittedApplicant, exportApplicant } from "../helpers/staff-edit-fixtures";
import { ZVOOVE_ALIGNMENT_REMINDER } from "../../lib/staff-edit/messages";

// BANK-02: the bank behind an IBAN is identified automatically and shown to the
// applicant before saving, and to Office and Lohn next to the IBAN.

const COMMERZBANK_IBAN = "DE89370400440532013000";
const DKB_IBAN = "DE02120300000000202051";
const UNKNOWN_BLZ_IBAN = "DE37999999990123456789";
const FOREIGN_IBAN = "GB29NWBK60161331926819";

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function loginLohn(page: Page): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
  await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

const section = (page: Page, name: string) =>
  page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });

const bankNotice = (page: Page) => page.getByTestId("bank-identification");

test.describe("BANK-02 applicant bank step", () => {
  test("shows bank name and BIC before saving, never a stale bank, and persists the identification", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);
    await expect(page.getByRole("heading", { name: "Bank- und Steuerangaben" })).toBeVisible();

    // nothing yet
    await expect(bankNotice(page)).toBeEmpty();

    // a valid German IBAN: bank and BIC appear before "Speichern und weiter" is clicked
    await fillBankTaxStep(page, { accountHolder: "Erika Mustermann", iban: COMMERZBANK_IBAN });
    await expect(bankNotice(page).getByText("Commerzbank", { exact: true })).toBeVisible();
    await expect(bankNotice(page).getByText("COBADEFFXXX", { exact: true })).toBeVisible();

    // another bank replaces it; the old one is gone
    await page.getByLabel("IBAN", { exact: false }).fill(DKB_IBAN);
    await expect(bankNotice(page).getByText("Deutsche Kreditbank Berlin", { exact: true })).toBeVisible();
    await expect(bankNotice(page).getByText("BYLADEM1001", { exact: true })).toBeVisible();
    await expect(page.getByText("Commerzbank", { exact: true })).toHaveCount(0);

    // an incomplete IBAN shows nothing
    await page.getByLabel("IBAN", { exact: false }).fill("DE0212030000");
    await expect(bankNotice(page)).toBeEmpty();

    // bank name and BIC are results, not inputs
    await expect(page.getByLabel("BIC", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Bankname", { exact: false })).toHaveCount(0);

    await page.getByLabel("IBAN", { exact: false }).fill(DKB_IBAN);
    await expect(bankNotice(page).getByText("Deutsche Kreditbank Berlin", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/additional-info`));

    const { rows } = await dbPool.query(
      `select iban, bank_code, bank_name, bic, bank_lookup_status, bank_lookup_source from public.applicant_profiles where applicant_id = $1`,
      [applicant.applicantId],
    );
    expect(rows[0]).toEqual({
      iban: DKB_IBAN,
      bank_code: "12030000",
      bank_name: "Deutsche Kreditbank Berlin",
      bic: "BYLADEM1001",
      bank_lookup_status: "identified",
      bank_lookup_source: "bundesbank_blz",
    });

    // coming back shows the saved bank immediately
    await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);
    await expect(bankNotice(page).getByText("Deutsche Kreditbank Berlin", { exact: true })).toBeVisible();
  });

  test("an unknown bank and a foreign IBAN show a neutral message and never block saving", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);

    await fillBankTaxStep(page, { accountHolder: "Erika Mustermann", iban: UNKNOWN_BLZ_IBAN });
    await expect(bankNotice(page).getByText(/Bank nicht automatisch erkannt/)).toBeVisible();
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(/additional-info/);
    let status = await dbPool.query("select bank_lookup_status, bank_name, bic from public.applicant_profiles where applicant_id = $1", [applicant.applicantId]);
    expect(status.rows[0]).toEqual({ bank_lookup_status: "not_found", bank_name: null, bic: null });

    await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);
    await page.getByLabel("IBAN", { exact: false }).fill(FOREIGN_IBAN);
    await expect(bankNotice(page).getByText(/Bank nicht automatisch ermittelt/)).toBeVisible();
    await expect(bankNotice(page).getByText("BIC", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(/additional-info/);
    status = await dbPool.query("select bank_lookup_status, bank_name, bic, bank_code from public.applicant_profiles where applicant_id = $1", [applicant.applicantId]);
    expect(status.rows[0]).toEqual({ bank_lookup_status: "not_applicable", bank_name: null, bic: null, bank_code: null });
  });

  test("the identification fits the viewport (desktop and phone)", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);
    await fillBankTaxStep(page, { accountHolder: "Erika Mustermann", iban: COMMERZBANK_IBAN });
    await expect(bankNotice(page).getByText("Commerzbank", { exact: true })).toBeVisible();

    const box = await bankNotice(page).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
});

test.describe("BANK-02 Office and Lohn", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" });
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnEmail);
  });

  test("Office sees holder, IBAN, bank name and BIC; a corrected IBAN re-identifies the bank (before the export)", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicantId = await createSubmittedApplicant(serviceClient, tracker);
    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const bank = section(page, "Bank");
    await expect(bank.getByText("Max Mustermann", { exact: true })).toBeVisible();
    await expect(bank.getByText("DE89 3704 0044 0532 0130 00")).toBeVisible();
    await expect(bank.getByText("Bankname", { exact: true })).toBeVisible();
    await expect(bank.getByText("Commerzbank", { exact: true })).toBeVisible(); // applicant saved before BANK-02: identified live
    await expect(bank.getByText("COBADEFFXXX", { exact: true })).toBeVisible();

    await bank.getByRole("button", { name: "Bearbeiten" }).click();
    const form = page.getByRole("form", { name: "Bank bearbeiten" });
    await expect(form.getByLabel(/^IBAN/)).toHaveValue(COMMERZBANK_IBAN);
    await expect(form.getByLabel(/Bankname|BIC/)).toHaveCount(0); // no separate bank fields to edit
    await form.getByLabel(/^IBAN/).fill(DKB_IBAN);
    await form.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Änderungen gespeichert." })).toBeVisible();

    await expect(section(page, "Bank").getByText("Deutsche Kreditbank Berlin", { exact: true })).toBeVisible();
    await expect(section(page, "Bank").getByText("BYLADEM1001", { exact: true })).toBeVisible();
    await expect(section(page, "Bank").getByText("Commerzbank", { exact: true })).toHaveCount(0);

    const { rows } = await dbPool.query("select bank_code, bank_name, bic, bank_lookup_status from public.applicant_profiles where applicant_id = $1", [applicantId]);
    expect(rows[0]).toEqual({ bank_code: "12030000", bank_name: "Deutsche Kreditbank Berlin", bic: "BYLADEM1001", bank_lookup_status: "identified" });

    // the history lists the IBAN change only (masked) - never the derived bank
    await page.getByRole("button", { name: "Änderungsverlauf" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("listitem")).toHaveCount(1); // wait for the history to load
    const text = await dialog.innerText();
    expect(text).toContain("•••• 3000");
    expect(text).toContain("•••• 2051");
    expect(text).not.toMatch(/Commerzbank|Deutsche Kreditbank|COBADEFFXXX|BYLADEM1001/);
  });

  test("after the export Office can no longer edit the bank section; Lohn sees all four fields in one card and can correct the IBAN", async ({
    browser,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicantId = await createSubmittedApplicant(serviceClient, tracker);
    await exportApplicant(serviceClient, applicantId, officeUserId);

    const officePage = await (await browser.newContext()).newPage();
    await loginOffice(officePage);
    await officePage.goto(`/office/applicants/${applicantId}`);
    await expect(section(officePage, "Bank").getByText("Commerzbank", { exact: true })).toBeVisible();
    await expect(section(officePage, "Bank").getByRole("button", { name: "Bearbeiten" })).toHaveCount(0);
    await officePage.context().close();

    const lohnPage = await (await browser.newContext()).newPage();
    await loginLohn(lohnPage);
    await lohnPage.goto(`/lohn/applicants/${applicantId}`);

    // ONE banking section: the Bankverbindung comparison card holds all four fields
    const bank = lohnPage.locator('section[aria-labelledby="crosscheck-bank"]');
    await expect(bank.getByRole("heading", { name: "Bankverbindung" })).toBeVisible();
    await expect(lohnPage.getByRole("heading", { name: "Bank", exact: true })).toHaveCount(0);
    await expect(bank.getByRole("row", { name: /^Kontoinhaber/ }).getByText("Max Mustermann")).toBeVisible();
    await expect(bank.getByRole("row", { name: /^IBAN/ }).getByText("DE89 3704 0044 0532 0130 00")).toHaveCount(2); // PowerPeople | An Zvoove übertragen
    await expect(bank.getByRole("row", { name: /^Bankname/ }).getByText("Commerzbank")).toBeVisible();
    await expect(bank.getByRole("row", { name: /^BIC/ }).getByText("COBADEFFXXX")).toBeVisible();
    // the IBAN is shown nowhere else on the page
    expect((await lohnPage.locator("main").innerText()).split("DE89 3704 0044 0532 0130 00").length - 1).toBe(2);

    // correction through the existing Bearbeiten of that same card
    await expect(bank.getByRole("button", { name: "Bearbeiten" })).toHaveCount(1);
    await bank.getByRole("button", { name: "Bearbeiten" }).click();
    const form = lohnPage.getByRole("form", { name: "Bank bearbeiten" });
    await form.getByLabel(/^IBAN/).fill(DKB_IBAN);
    await form.getByRole("button", { name: "Speichern" }).click();
    // an IBAN correction by Lohn comes with the manual-alignment reminder for Zvoove (unchanged behavior)
    await expect(lohnPage.getByRole("status").filter({ hasText: ZVOOVE_ALIGNMENT_REMINDER })).toBeVisible();
    await expect(bank.getByRole("row", { name: /^Bankname/ }).getByText("Deutsche Kreditbank Berlin")).toBeVisible();
    await expect(bank.getByRole("row", { name: /^BIC/ }).getByText("BYLADEM1001")).toBeVisible();
    await expect(bank.getByText("Commerzbank")).toHaveCount(0);

    const { rows } = await dbPool.query("select bank_name, bank_lookup_status from public.applicant_profiles where applicant_id = $1", [applicantId]);
    expect(rows[0]).toEqual({ bank_name: "Deutsche Kreditbank Berlin", bank_lookup_status: "identified" });
    await lohnPage.context().close();
  });
});
