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
    for (const label of ["Exportiert", "Nachreichung offen", "Erledigt"]) {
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

    // T5 gate: the exported document is unchecked, so completion is not offered yet.
    const documentCard = page.getByTestId(`lohn-document-${applicant.documents.infection_protection_instruction}`);
    const permitCard = page.getByTestId(`lohn-document-${applicant.documents.residence_permit}`);
    await expect(page.getByTestId("lohn-review-progress")).toHaveText("0 von 2 Dokumenten geprüft · 2 noch zu prüfen");
    await expect(documentCard.getByText("Noch zu prüfen")).toBeVisible();
    await expect(page.getByRole("button", { name: "Als erledigt markieren" })).toBeDisabled();
    await expect(page.getByText("Bitte prüfen Sie zuerst alle aktuellen Dokumente.")).toBeVisible();

    // Lohn reviews the documents one by one; one unchecked document still blocks ...
    // dispatchEvent, not click(): same mobile-chromium hit-test geometry problem documented in
    // office-batch-export.spec.ts — the T0 cross-check table above makes the page wider than the
    // device, so Playwright's click point for a card low on the page lands on the neighbouring card
    // even after scrollIntoViewIfNeeded(). The button is real, enabled and visible (a disabled
    // button would not receive the event); the visible result is asserted right below.
    await documentCard.getByRole("button", { name: "Als geprüft markieren" }).dispatchEvent("click");
    await expect(page.getByTestId("lohn-review-progress")).toHaveText("1 von 2 Dokumenten geprüft · 1 noch zu prüfen");
    await expect(documentCard.getByText("Noch zu prüfen")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Als erledigt markieren" })).toBeDisabled();
    await permitCard.getByRole("button", { name: "Als geprüft markieren" }).dispatchEvent("click");
    await expect(page.getByTestId("lohn-review-progress")).toHaveText("2 von 2 Dokumenten geprüft");

    // ... and completion becomes available. Erledigt.
    await expect(page.getByRole("button", { name: "Als erledigt markieren" })).toBeEnabled();
    await page.getByRole("button", { name: "Als erledigt markieren" }).click();
    // The page re-renders as Erledigt (the action disappears with the state).
    await expect(page.getByText(/Zuletzt erledigt:.*Lena Lohn/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Als erledigt markieren" })).toHaveCount(0);

    // The non-EU fixture has no uploaded work permit: it is an outstanding requirement, so the applicant is processed
    // but not yet in Erledigt. It is listed under Nachreichung offen / Noch nicht hochgeladen ...
    await page.goto("/lohn/completed");
    await expect(page.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toHaveCount(0);
    await page.goto("/lohn/recent");
    const openRow = page.getByTestId("nachreichung-offen").locator(`[data-record-id="${applicant.applicantId}"]`);
    await expect(openRow).toContainText("Arbeitserlaubnis");
    // ... and resolving that requirement (Nicht erforderlich, with a reason) makes it eligible for Erledigt.
    await openRow.getByRole("button", { name: /Nicht erforderlich/ }).click();
    await page.getByLabel(/Grund/).fill("Arbeitserlaubnis liegt in der Personalakte");
    await page.getByRole("button", { name: "Als nicht erforderlich speichern" }).click();
    await expect(openRow).toHaveCount(0);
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

  test("zero exported documents: nothing to review, no error, and completion is allowed", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    // EU applicant: no permit requirement, so nothing is outstanding and completion leads to Erledigt
    const applicant = await createExportedApplicantForTest(serviceClient, tracker, officeUserId, { eu: true });
    await dbPool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = $1)`,
      [applicant.applicantId],
    );

    await loginLohn(page);
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
    await page.goto(`/lohn/applicants/${applicant.applicantId}`);

    await expect(page.getByTestId("lohn-review-progress")).toHaveText("Keine Dokumente zur Prüfung.");
    await expect(page.getByText("Bitte prüfen Sie zuerst alle aktuellen Dokumente.")).toHaveCount(0);
    await page.getByRole("button", { name: "Als erledigt markieren" }).click();
    await expect(page.getByText(/Zuletzt erledigt:.*Lena Lohn/)).toBeVisible();

    await page.goto("/lohn/completed");
    await expect(page.locator(`a[href="/lohn/applicants/${applicant.applicantId}"]`)).toBeVisible();
  });

  test("the PowerPeople profile section shows full Steuer-ID and SV-Nr, employment answers, and historical NULLs as 'Nicht angegeben'", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const seeded = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    // The fixture applicant now passes the T6 submission gate, so it carries
    // T2 answers. Model the historical (pre-T2) applicant the old RPC left
    // behind by clearing exactly those columns.
    const historical = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    await dbPool.query(
      `update public.applicant_profiles set
         current_employer_name = null, current_employment_type = null,
         had_temp_agency_employment_18m = null, prior_agency_employer_name = null,
         prior_agency_from = null, prior_agency_to = null, prior_agency_client_name = null,
         had_short_term_employment_this_year = null, short_term_employment_days = null,
         short_term_employment_year = null
       where applicant_id = $1`,
      [historical.applicantId],
    );
    await dbPool.query(
      `update public.applicant_profiles set
         tax_id = '12345678903',
         social_security_number = '12010180A123',
         current_status = 'employed',
         current_employer_name = 'Werk GmbH',
         current_employment_type = 'full_time',
         had_temp_agency_employment_18m = true,
         prior_agency_employer_name = 'ZA AG',
         prior_agency_client_name = 'Kunde GmbH',
         prior_agency_from = '2025-01-15',
         prior_agency_to = '2025-03-31',
         had_short_term_employment_this_year = true,
         short_term_employment_days = 11,
         short_term_employment_year = 2026,
         has_secondary_employment = true,
         secondary_employment_type = 'part_time',
         secondary_employer_name = 'Nebenjob GmbH'
       where applicant_id = $1`,
      [seeded.applicantId],
    );

    await loginLohn(page);
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });

    await page.goto(`/lohn/applicants/${seeded.applicantId}`);
    const profile = page.getByRole("region", { name: "Weitere Angaben aus PowerPeople" });
    await expect(profile).toBeVisible();
    await expect(profile.getByText("nicht Teil der oben dargestellten Zvoove-Exportdaten")).toBeVisible();

    // Order: Exportierte Daten -> Weitere Angaben aus PowerPeople -> Dokumente.
    const h2 = await page.getByRole("heading", { level: 2 }).allTextContents();
    expect(h2.filter((t) => ["Exportierte Daten", "Weitere Angaben aus PowerPeople", "Dokumente"].includes(t))).toEqual([
      "Exportierte Daten",
      "Weitere Angaben aus PowerPeople",
      "Dokumente",
    ]);

    const steuer = profile.getByRole("region", { name: "Steuer" });
    await expect(steuer).toContainText("12345678903"); // full, not masked
    const sv = profile.getByRole("region", { name: "Versicherung", exact: true });
    await expect(sv).toContainText("12010180A123"); // full
    const employment = profile.getByRole("region", { name: "Beschäftigung" });
    await expect(employment).toContainText("Hauptbeschäftigung");
    await expect(employment).toContainText("Werk GmbH");
    await expect(employment).toContainText("Vollzeit");
    await expect(employment).toContainText("15.01.2025");
    await expect(employment).toContainText("Kurzfristige Beschäftigung im Jahr 2026");
    await expect(employment).toContainText("Ja, 11 Tage");
    await expect(employment).toContainText("Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)");
    await expect(employment).toContainText("Nebenjob GmbH");
    // Non-EU with a stored residence permit; the work permit date stays in Exportierte Daten only.
    const residence = profile.getByRole("region", { name: "Aufenthalt" });
    await expect(residence).toContainText("Aufenthaltstitel gültig bis");
    await expect(residence).not.toContainText("Arbeitserlaubnis");
    await expect(profile.getByText("EU-Bürger")).toHaveCount(0);

    await page.goto(`/lohn/applicants/${historical.applicantId}`);
    const historicalProfile = page.getByRole("region", { name: "Weitere Angaben aus PowerPeople" });
    const historicalEmployment = historicalProfile.getByRole("region", { name: "Beschäftigung" });
    await expect(historicalEmployment.getByText("Kurzfristige Beschäftigung", { exact: true })).toBeVisible();
    await expect(historicalEmployment).not.toContainText("im Jahr");
    // Legacy 'employed' save: employer and Vollzeit/Teilzeit were never asked.
    await expect(historicalEmployment).toContainText("Hauptbeschäftigung");
    await expect(historicalEmployment).toContainText("Nicht angegeben");
    await expect(historicalEmployment).not.toContainText("Vollzeit");
    await expect(historicalProfile.getByRole("region", { name: "Steuer" })).toContainText("Nicht angegeben");
  });

  test("Aufenthalt: only a non-EU applicant sees it, in Exportierte Daten (Arbeitserlaubnis) and in the profile (Aufenthaltstitel); an EU applicant sees none", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    const nonEu = await createExportedApplicantForTest(serviceClient, tracker, officeUserId);
    const eu = await createExportedApplicantForTest(serviceClient, tracker, officeUserId, { eu: true });

    await loginLohn(page);
    await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });

    // Non-EU: Aufenthalt group in Exportierte Daten with the work permit
    // comparison, plus the profile card with the Aufenthaltstitel only.
    await page.goto(`/lohn/applicants/${nonEu.applicantId}`);
    const exportedNonEu = page.getByRole("region", { name: "Exportierte Daten" });
    await expect(exportedNonEu).toBeVisible();
    const crossCheckResidence = exportedNonEu.getByRole("region", { name: "Aufenthalt" });
    await expect(crossCheckResidence).toBeVisible();
    await expect(crossCheckResidence.getByRole("row", { name: /Arbeitserlaubnis gültig bis/ })).toContainText("01.01.2030");
    const profileNonEu = page.getByRole("region", { name: "Weitere Angaben aus PowerPeople" });
    await expect(profileNonEu.getByRole("region", { name: "Aufenthalt" })).toContainText("Aufenthaltstitel gültig bis");

    // EU: no Aufenthalt information anywhere on the page.
    await page.goto(`/lohn/applicants/${eu.applicantId}`);
    await expect(page.getByRole("heading", { name: "Exportierte Daten" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Persönliche Daten" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Exportierte Daten" }).getByRole("region", { name: "Aufenthalt" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Aufenthalt", exact: true })).toHaveCount(0);
    await expect(page.getByText("Arbeitserlaubnis gültig bis")).toHaveCount(0);
    await expect(page.getByText("Aufenthaltstitel gültig bis")).toHaveCount(0);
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
    // The other exported document is accepted, so only X's rejection is under test.
    await dbPool.query(
      `insert into public.lohn_document_checks (applicant_document_id, applicant_id, decision, branch)
       values ($1, $2, 'accepted', 'Mannheim')`,
      [applicant.documents.residence_permit, applicant.applicantId],
    );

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

    // A rejection is a review decision: it counts as reviewed (not "noch zu prüfen"), the
    // pending replacement does not block, and the applicant can be completed.
    await expect(page.getByTestId("lohn-review-progress")).toHaveText("2 von 2 Dokumenten geprüft");
    await expect(card.getByText("Noch zu prüfen")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Als erledigt markieren" })).toBeEnabled();
    await page.getByRole("button", { name: "Als erledigt markieren" }).click();
    await expect(page.getByText(/Zuletzt erledigt:.*Lena Lohn/)).toBeVisible();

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
