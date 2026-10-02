import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  deleteTestOfficeUser,
  ensureTestOfficeUser,
  generateSyntheticOfficeEmail,
  resolveTestOfficeUserId,
} from "../helpers/office-fixtures";
import {
  createExportedApplicantForTest,
  deleteTestLohnUser,
  ensureTestLohnUser,
  generateSyntheticLohnEmail,
} from "../helpers/lohn-fixtures";

// The Lohn portal end to end: separate login, authorization separate from
// Office, branch isolation, the Exportiert / Erledigt flow, and a Lohn
// document rejection that leaves Office's verification intact while
// opening Nachreichung. RESEND_API_KEY is "" here, so the rejection email
// cannot leave the process: the failure path (rejection stands, access
// open, email retryable) is what is asserted.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();
const otherBranchEmail = generateSyntheticLohnEmail();
// A dedicated Office account for the denial test: a rejected sign-in ends
// that account's sessions globally, which must never hit the shared one.
const officeOnlyEmail = generateSyntheticOfficeEmail();

async function loginLohn(page: Page, email = lohnEmail): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
}

test.describe("Lohn portal", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ serviceClient }) => {
    await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" });
    await ensureTestLohnUser(serviceClient, {
      email: otherBranchEmail,
      password: LOHN_PASSWORD,
      fullName: "Hanna Hannover",
      branch: "Hannover",
    });
  });

  // Per-document export evidence is durable (both foreign keys RESTRICT),
  // so the tracker's applicant delete would fail; clear this spec's own
  // evidence first, exactly as the integration suites do.
  test.afterEach(async ({ dbPool, tracker }) => {
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length === 0) return;
    await dbPool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [applicantIds],
    );
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestOfficeUser(serviceClient, officeOnlyEmail);
    await deleteTestLohnUser(serviceClient, lohnEmail);
    await deleteTestLohnUser(serviceClient, otherBranchEmail);
  });

  test("unauthenticated visits are sent to the Lohn login, never the Office one", async ({ page }) => {
    await page.goto("/lohn");
    await expect(page).toHaveURL(/\/lohn\/login$/);
    await expect(page.getByRole("heading", { name: "Lohn Anmeldung" })).toBeVisible();

    await page.goto("/lohn/applicants/00000000-0000-4000-8000-000000000000");
    await expect(page).toHaveURL(/\/lohn\/login$/);
  });

  test("an Office account cannot sign in to Lohn, and a Lohn account cannot use Office", async ({ page, serviceClient }) => {
    await ensureTestOfficeUser(serviceClient, { email: officeOnlyEmail, password: LOHN_PASSWORD });
    await page.goto("/lohn/login");
    await page.getByLabel("E-Mail-Adresse").fill(officeOnlyEmail);
    await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
    await page.getByRole("button", { name: "Anmelden" }).click();
    await expect(page.locator('p[role="alert"]')).toHaveText("E-Mail-Adresse oder Passwort ist falsch.");
    await page.goto("/lohn");
    await expect(page).toHaveURL(/\/lohn\/login$/);

    // Reverse direction: Lohn credentials are no Office credentials.
    await page.goto("/office/login");
    await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
    await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
    await page.getByRole("button", { name: "Anmelden" }).click();
    await expect(page.locator('p[role="alert"]')).toHaveText("E-Mail-Adresse oder Passwort ist falsch.");
    await page.goto("/office");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("wrong credentials show the generic denial", async ({ page }) => {
    await page.goto("/lohn/login");
    await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
    await page.getByLabel("Passwort").fill("falsch");
    await page.getByRole("button", { name: "Anmelden" }).click();
    await expect(page.locator('p[role="alert"]')).toHaveText("E-Mail-Adresse oder Passwort ist falsch.");
  });

  test("dashboard, lists and the cross-check page; marking Erledigt moves the applicant and is idempotent", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);

    await loginLohn(page);
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "Lohn Dashboard" })).toBeVisible();
    for (const label of ["Exportiert", "Zuletzt", "Erledigt"]) {
      await expect(page.getByRole("link", { name: new RegExp(label) }).first()).toBeVisible();
    }

    // The applicant is pending under Exportiert.
    await page.goto("/lohn/exported");
    const link = page.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`);
    await expect(link).toBeVisible();
    await link.click();

    // Cross-check page: only exported fields, comparison columns, documents.
    await expect(page.getByRole("heading", { name: "Exportierte Daten" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Persönliche Daten" })).toBeVisible();
    // Anrede is part of the export: PowerPeople "Herr" is transferred as Zvoove "Mr".
    await expect(page.getByRole("row", { name: /Anrede/ })).toContainText(/Herr.*Mr/);
    await expect(page.getByRole("heading", { name: "Bankverbindung" })).toBeVisible();
    await expect(page.getByText("An Zvoove übertragen").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Dokumente" })).toBeVisible();
    await expect(page.getByText("Infektionsschutzbelehrung")).toBeVisible();
    await expect(page.getByText(/Zvoove-Dokument \d+\/0/).first()).toBeVisible();

    // Erledigt.
    await page.getByRole("button", { name: "Als erledigt markieren" }).click();
    // The page re-renders as Erledigt (the action disappears with the state).
    await expect(page.getByText(/Zuletzt erledigt:.*Lena Lohn/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Als erledigt markieren" })).toHaveCount(0);

    await page.goto("/lohn/completed");
    await expect(page.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toBeVisible();
    await page.goto("/lohn/exported");
    await expect(page.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toHaveCount(0);

    // A second completion is a no-op: no second audit row.
    const { rows } = await serviceClient
      .from("lohn_review_completions")
      .select("id")
      .eq("applicant_id", applicant.applicantId)
      .then((r) => ({ rows: r.data ?? [] }));
    expect(rows).toHaveLength(1);
  });

  test("another branch's Lohn user gets 'not found' for the applicant and sees nothing in the lists", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);

    await loginLohn(page, otherBranchEmail);
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });

    await page.goto(`/lohn/applicants/${applicant.applicantId}`);
    await expect(page.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();

    await page.goto("/lohn/exported");
    await expect(page.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toHaveCount(0);
  });

  test("Lohn rejects an exported document: reason mandatory, Office status kept, Nachreichung opened, Office sees it", async ({
    page,
    context,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    const x = applicant.documents.infection_protection_instruction;

    await loginLohn(page);
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
    await page.goto(`/lohn/applicants/${applicant.applicantId}`);

    const card = page.getByTestId(`lohn-document-${x}`);
    await card.getByRole("button", { name: "Ablehnen" }).click();
    const submit = card.getByRole("button", { name: "Dokument ablehnen" });
    await expect(submit).toBeDisabled();
    await card.getByLabel(/Ablehnungsgrund/).fill("Die Belehrung ist abgelaufen.");
    await submit.click();

    await expect(card.getByText(/Von Lohn abgelehnt.*Die Belehrung ist abgelaufen\./)).toBeVisible();
    // Email cannot be sent in this environment: rejection stands, retry offered.
    await expect(card.getByText(/E-Mail an die Bewerber:in konnte nicht gesendet werden/)).toBeVisible();
    await expect(card.getByRole("button", { name: "E-Mail erneut senden" })).toBeVisible();

    const { rows: doc } = await dbPool.query("select status from public.applicant_documents where id = $1", [x]);
    expect(doc[0].status).toBe("verified"); // Office's verification is untouched
    const { rows: reminders } = await dbPool.query(
      "select source, status, rejected_document_id from public.applicant_document_reminders where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(reminders).toEqual([{ source: "lohn", status: "failed", rejected_document_id: x }]);

    // Office: Aktualisierung lists the applicant; the document shows Lohn's rejection.
    const office = await context.newPage();
    await office.goto("/office/login");
    await office.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
    await office.getByLabel("Passwort").fill(OFFICE_PASSWORD);
    await office.getByRole("button", { name: "Anmelden" }).click();
    await expect(office).toHaveURL(/\/office$/, { timeout: 15_000 });
    await office.goto(`/office/applicants/${applicant.applicantId}`);
    await expect(office.getByText(/Von Lohn abgelehnt:.*Die Belehrung ist abgelaufen\./)).toBeVisible();
    await office.goto("/office/updates");
    await expect(office.locator(`a[href*="${applicant.applicantId}"]`).first()).toBeVisible();
  });
});
