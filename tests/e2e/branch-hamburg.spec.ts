import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import JSZip from "jszip";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  fillAdditionalInfoStep,
  fillAddressStep,
  fillBankTaxStep,
  fillEmploymentStep,
  fillPersonalDataStep,
  clickSaveAndContinue,
} from "../helpers/e2e/forms";
import { uploadInputFor } from "../helpers/e2e/documents";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../helpers/office-fixtures";
import {
  createExportedApplicantForTest,
  deleteTestLohnUser,
  ensureTestLohnUser,
  generateSyntheticLohnEmail,
} from "../helpers/lohn-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// Hamburg through the real browser: an applicant chooses it and submits,
// Hamburg Office and Lohn work with their applicants, and another branch's
// staff cannot open them. Accounts are synthetic and local; no email can
// leave the process and Zvoove has no key (playwright.config.ts). The Zvoove
// office id is synthetic and exists only while this file runs.

const PASSWORD = "Branch-E2E-Password-1!";
const SYNTHETIC_HAMBURG_OFFICE = 987_700;
const hamburgOffice = generateSyntheticOfficeEmail();
const mannheimOffice = generateSyntheticOfficeEmail();
const hamburgLohn = generateSyntheticLohnEmail();
const mannheimLohn = generateSyntheticLohnEmail();

async function login(page: Page, portal: "office" | "lohn", email: string): Promise<void> {
  await page.context().clearCookies();
  await page.goto(`/${portal}/login`);
  await page.getByLabel("E-Mail-Adresse").fill(email);
  await page.getByLabel("Passwort").fill(PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(new RegExp(`/${portal}$`), { timeout: 15_000 });
}

test.describe("Hamburg branch", () => {
  test.describe.configure({ mode: "serial" });
  let hamburgOfficeId: string;

  test.beforeAll(async ({ serviceClient, dbPool }) => {
    await dbPool.query(
      "insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Hamburg') on conflict do nothing",
      [SYNTHETIC_HAMBURG_OFFICE],
    );
    hamburgOfficeId = (
      await ensureTestOfficeUser(serviceClient, { email: hamburgOffice, password: PASSWORD, branch: "Hamburg" })
    ).userId;
    await ensureTestOfficeUser(serviceClient, { email: mannheimOffice, password: PASSWORD, branch: "Mannheim" });
    await ensureTestLohnUser(serviceClient, { email: hamburgLohn, password: PASSWORD, branch: "Hamburg" });
    await ensureTestLohnUser(serviceClient, { email: mannheimLohn, password: PASSWORD, branch: "Mannheim" });
  });

  test.afterEach(async ({ dbPool, tracker }) => {
    const applicantIds = tracker.getTrackedApplicantIds();
    if (applicantIds.length === 0) return;
    await dbPool.query(
      `delete from public.applicant_zvoove_document_exports
        where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
      [applicantIds],
    );
  });

  test.afterAll(async ({ serviceClient, dbPool }) => {
    await deleteTestOfficeUser(serviceClient, hamburgOffice);
    await deleteTestOfficeUser(serviceClient, mannheimOffice);
    await deleteTestLohnUser(serviceClient, hamburgLohn);
    await deleteTestLohnUser(serviceClient, mannheimLohn);
    await dbPool.query("delete from public.zvoove_office_branches where zvoove_office_id = $1", [SYNTHETIC_HAMBURG_OFFICE]);
  });

  test("an applicant chooses Hamburg, submits, and only Hamburg Office can open the applicant", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    test.setTimeout(150_000);
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    const step = (name: string) => new RegExp(`/onboarding/${applicant.resumeTokenId}/${name}$`);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/personal-data`);
    await fillPersonalDataStep(page, {
      firstName: "Hanna",
      lastName: "Hanseat",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "Hamburg",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      salutation: "Frau",
      gender: "Weiblich",
      maritalStatus: "Ledig / Sonstiges",
      branch: "Hamburg",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(step("address"));
    await fillAddressStep(page, {
      street: "Musterstraße",
      houseNumber: "1",
      postalCode: "20095",
      city: "Hamburg",
      country: "Deutschland",
      contactPhone: "+49 40 1234567",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(step("employment"));
    await fillEmploymentStep(page, {
      currentStatus: "Hauptbeschäftigung",
      currentEmployerName: "Beispiel GmbH",
      currentEmploymentType: "Teilzeit",
      desiredStartDate: "2027-01-01",
      hasSecondaryEmployment: "Nein",
      shortTermEmploymentDays: 12,
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(step("bank-tax"));
    await fillBankTaxStep(page, { accountHolder: "Hanna Hanseat", iban: "DE89370400440532013000" });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(step("additional-info"));
    await fillAdditionalInfoStep(page, {
      insuranceType: "Gesetzlich versichert",
      insuranceStatus: "Selbst versichert",
      providerName: "AOK",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(step("documents"));
    await page.getByRole("button", { name: "Jetzt hochladen" }).click();
    await uploadInputFor(page, "Infektionsschutzbelehrung").setInputFiles({
      name: "e2e-hamburg.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await expect(page.getByText("Alle erforderlichen Dokumente wurden hochgeladen.")).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(step("review"));
    await page.getByRole("checkbox", { name: /Ich bestätige, dass ich die vorstehenden Angaben/ }).check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page.getByRole("checkbox", { name: /hochgeladenen Dokumente/ }).check();
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible({
      timeout: 15_000,
    });

    const { rows } = await dbPool.query(
      "select form_version, snapshot_canonical from public.applicant_submissions where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(rows[0].form_version).toBe("2026-12-04-v5");
    expect(rows[0].snapshot_canonical).toMatch(/"value_label": ?"Hamburg"/);

    await login(page, "office", hamburgOffice);
    await expect(page.getByTestId("branch-badge")).toHaveText("Hamburg");
    await page.goto("/office/applicants?search=Hanseat");
    await expect(page.getByText("Hanseat").first()).toBeVisible();
    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await expect(page.getByRole("heading", { level: 1, name: /Hanna Hanseat/ })).toBeVisible();

    // Document review and the step to export_ready are covered by their own specs; here they only
    // make the Hamburg export available.
    const { data: documents } = await serviceClient
      .from("applicant_documents")
      .select("id")
      .eq("applicant_id", applicant.applicantId);
    const actor = { p_office_user_id: hamburgOfficeId, p_office_branch: "Hamburg" };
    for (const document of documents ?? []) {
      expectRpcSuccess(
        await serviceClient.rpc("office_verify_applicant_document", {
          p_applicant_id: applicant.applicantId,
          p_document_id: document.id,
          ...actor,
        }),
      );
    }
    expectRpcSuccess(
      await serviceClient.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicant.applicantId,
        p_target_status: "export_ready",
        ...actor,
      }),
    );
    await page.reload();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Dokumente herunterladen" }).click();
    const zip = await JSZip.loadAsync(await readFile((await (await download).path())!));
    expect(Object.keys(zip.files).some((name) => name.startsWith("Dokumente/"))).toBe(true);

    await login(page, "office", mannheimOffice);
    await expect(page.getByTestId("branch-badge")).toHaveText("Mannheim");
    await page.goto("/office/applicants?search=Hanseat");
    await expect(page.getByText("Hanseat")).toHaveCount(0);
    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await expect(page.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
    await expect(page.getByText(/Hanseat/)).toHaveCount(0);
  });

  test("Hamburg Lohn reviews an exported Hamburg applicant; Mannheim Lohn cannot open it", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const exported = await createExportedApplicantForTest(serviceClient, tracker, hamburgOfficeId, {
      eu: true,
      branch: "Hamburg",
      zvooveOfficeId: SYNTHETIC_HAMBURG_OFFICE,
    });

    await login(page, "lohn", hamburgLohn);
    await expect(page.getByTestId("branch-badge")).toHaveText("Hamburg");
    await page.goto(`/lohn/applicants/${exported.applicantId}`);
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(exported.firstName) })).toBeVisible();

    await login(page, "lohn", mannheimLohn);
    await page.goto(`/lohn/applicants/${exported.applicantId}`);
    await expect(page.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(exported.firstName) })).toHaveCount(0);
  });
});
