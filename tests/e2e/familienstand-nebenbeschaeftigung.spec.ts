import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  berlinTodayForTest,
  completeEuApplicantProfile,
  saveValidAddress,
  saveValidPersonalData,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// Familienstand (Ledig / Sonstiges; Geschieden retired) and Nebenbeschäftigung
// (Vollzeit retired; employer / training company required once a type is
// chosen). Historical values stay readable and must be re-selected on save.

const SAVE = { name: "Speichern und weiter" };
const SECONDARY_EMPLOYER = "Name des Arbeitgebers / Ausbildungsbetriebs";
const REVIEW_ROW = "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)";

function secondarySelect(page: Page) {
  return page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/);
}

function typeSelect(page: Page) {
  return page.getByLabel("Art der bestehenden Beschäftigung", { exact: false });
}

function employerInput(page: Page) {
  return page.getByLabel(SECONDARY_EMPLOYER, { exact: false });
}

async function optionLabels(select: ReturnType<Page["getByLabel"]>): Promise<string[]> {
  return select.locator("option").allTextContents();
}

test.describe("Familienstand", () => {
  test("applicants choose between Ledig / Sonstiges and Verheiratet; Ledig / Sonstiges is stored as the canonical Ledig", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { maritalStatus: null }));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/personal-data`);
    const select = page.getByLabel("Familienstand", { exact: false });
    expect((await optionLabels(select)).filter((label) => label !== "Bitte wählen")).toEqual([
      "Ledig / Sonstiges",
      "Verheiratet",
    ]);

    await select.selectOption({ label: "Ledig / Sonstiges" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/address$`));

    const { rows } = await dbPool.query("select marital_status from public.applicant_profiles where applicant_id = $1", [
      applicant.applicantId,
    ]);
    expect(rows[0].marital_status).toBe("Ledig");

    await page.goto(`/onboarding/${applicant.resumeTokenId}/personal-data`);
    await expect(page.getByLabel("Familienstand", { exact: false })).toHaveValue("Ledig");
    await expect(page.getByLabel("Familienstand", { exact: false }).locator("option:checked")).toHaveText("Ledig / Sonstiges");
  });

  test("a historical Geschieden is kept, labelled 'bitte neu auswählen', blocks the save until re-selected, and is never migrated automatically", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { maritalStatus: "Geschieden" }));

    // Merely opening the page never rewrites the stored value.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/personal-data`);
    const select = page.getByLabel("Familienstand", { exact: false });
    await expect(select).toHaveValue("Geschieden");
    await expect(select.locator("option:checked")).toHaveText("Geschieden (bitte neu auswählen)");
    expect(await optionLabels(select)).toEqual([
      "Bitte wählen",
      "Geschieden (bitte neu auswählen)",
      "Ledig / Sonstiges",
      "Verheiratet",
    ]);
    const untouched = await dbPool.query("select marital_status from public.applicant_profiles where applicant_id = $1", [
      applicant.applicantId,
    ]);
    expect(untouched.rows[0].marital_status).toBe("Geschieden");

    await page.getByRole("button", SAVE).click();
    await expect(page.getByText("Bitte wählen Sie eine gültige Option aus.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/personal-data$`));

    await select.selectOption({ label: "Verheiratet" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/address$`));
    const saved = await dbPool.query("select marital_status from public.applicant_profiles where applicant_id = $1", [
      applicant.applicantId,
    ]);
    expect(saved.rows[0].marital_status).toBe("Verheiratet");
  });

  test("Review shows Ledig as 'Ledig / Sonstiges' and a historical Geschieden cleanly as 'Geschieden'", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeEuApplicantProfile(serviceClient, applicant.applicantId, { employmentV2: true });

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Ledig / Sonstiges", { exact: true })).toBeVisible();

    await dbPool.query("update public.applicant_profiles set marital_status = 'Geschieden' where applicant_id = $1", [
      applicant.applicantId,
    ]);
    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Geschieden", { exact: true })).toBeVisible();
    await expect(page.getByText("Ledig / Sonstiges", { exact: true })).toHaveCount(0);
  });
});

test.describe("Nebenbeschäftigung: Vollzeit retired, employer / training company required", () => {
  async function seed(
    serviceClient: Parameters<typeof saveValidPersonalData>[0],
    applicantId: string,
  ) {
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
  }

  async function stored(
    dbPool: { query: (text: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> },
    applicantId: string,
  ) {
    const { rows } = await dbPool.query(
      `select has_secondary_employment as has, secondary_employment_type::text as type,
              secondary_employer_name as name
         from public.applicant_profiles where applicant_id = $1`,
      [applicantId],
    );
    return rows[0];
  }

  test("conditional required field: persisted, kept across a type change, restored on resume, cleared by 'Nein', shown in Review", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seed(serviceClient, applicant.applicantId);
    const employmentUrl = `/onboarding/${applicant.resumeTokenId}/employment`;

    await page.goto(employmentUrl);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Arbeitssuchend" });
    await secondarySelect(page).selectOption({ label: "Ja" });
    await expect(employerInput(page)).toHaveCount(0);

    expect((await optionLabels(typeSelect(page))).filter((label) => label !== "Bitte wählen")).toEqual([
      "Minijob",
      "Kurzfristige Beschäftigung",
      "Teilzeit",
      "Sonstiges",
    ]);

    await typeSelect(page).selectOption({ label: "Minijob" });
    await expect(employerInput(page)).toBeVisible();

    const { year } = berlinTodayForTest();
    await page.getByLabel(/Personaldienstleistungsunternehmen \(Zeitarbeit\) beschäftigt/).selectOption({ label: "Nein" });
    await page.getByLabel(`Waren Sie im Jahr ${year} bereits kurzfristig beschäftigt?`).selectOption({ label: "Nein" });

    // Mandatory.
    await page.getByRole("button", SAVE).click();
    await expect(page.getByText("Bitte geben Sie den Namen des Arbeitgebers bzw. Ausbildungsbetriebs ein.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${employmentUrl}$`));
    expect((await stored(dbPool, applicant.applicantId)).name).toBeNull();

    // Whitespace only is rejected as well.
    await employerInput(page).fill("   ");
    await page.getByRole("button", SAVE).click();
    await expect(page.getByText("Bitte geben Sie den Namen des Arbeitgebers bzw. Ausbildungsbetriebs ein.")).toBeVisible();

    // Changing the type keeps what was typed.
    await employerInput(page).fill("Nebenjob GmbH");
    await typeSelect(page).selectOption({ label: "Teilzeit" });
    await expect(employerInput(page)).toHaveValue("Nebenjob GmbH");
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    expect(await stored(dbPool, applicant.applicantId)).toEqual({ has: true, type: "part_time", name: "Nebenjob GmbH" });

    // Resume restores it; Review shows it.
    await page.goto(employmentUrl);
    await expect(typeSelect(page)).toHaveValue("part_time");
    await expect(employerInput(page)).toHaveValue("Nebenjob GmbH");
    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText(REVIEW_ROW, { exact: true })).toBeVisible();
    await expect(page.getByText("Nebenjob GmbH", { exact: true })).toBeVisible();

    // Nein clears the stored value; nothing stale is left to export.
    await page.goto(employmentUrl);
    await secondarySelect(page).selectOption({ label: "Nein" });
    await expect(employerInput(page)).toHaveCount(0);
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    expect(await stored(dbPool, applicant.applicantId)).toEqual({ has: false, type: null, name: null });
    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText(REVIEW_ROW, { exact: true })).toHaveCount(0);
  });

  test("an in-progress applicant with a typed Nebenbeschäftigung but no employer name is sent back from Review and can then submit", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeEuApplicantProfile(serviceClient, applicant.applicantId, { employmentV2: true });
    // The state an applicant saved before the field existed: typed answer, no name.
    await dbPool.query(
      "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'mini_job' where applicant_id = $1",
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toBeVisible();
    await expect(page.getByRole("button", { name: "Angaben verbindlich absenden" })).toBeDisabled();

    await page.getByRole("link", { name: "Beschäftigungsangaben ergänzen" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));
    await expect(employerInput(page)).toHaveValue("");
    await employerInput(page).fill("Nachgetragen GmbH");
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible();
  });

  test("a historical full_time Nebenbeschäftigung is kept, labelled 'bitte neu auswählen', and must be re-selected before saving — never converted silently", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeEuApplicantProfile(serviceClient, applicant.applicantId, { employmentV2: true });
    await dbPool.query(
      "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'full_time' where applicant_id = $1",
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(typeSelect(page)).toHaveValue("full_time");
    await expect(typeSelect(page).locator("option:checked")).toHaveText("Vollzeit (bitte neu auswählen)");
    expect((await stored(dbPool, applicant.applicantId)).type).toBe("full_time"); // opening changed nothing

    await employerInput(page).fill("Alter Arbeitgeber");
    await page.getByRole("button", SAVE).click();
    await expect(page.getByText("Bitte wählen Sie die Art der bestehenden Beschäftigung aus.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));
    expect(await stored(dbPool, applicant.applicantId)).toMatchObject({ type: "full_time", name: null });

    await typeSelect(page).selectOption({ label: "Teilzeit" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    expect(await stored(dbPool, applicant.applicantId)).toEqual({ has: true, type: "part_time", name: "Alter Arbeitgeber" });
  });

  test("a historical submitted applicant (full_time, no employer name) reads cleanly on Review and is never flagged", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeEuApplicantProfile(serviceClient, applicant.applicantId, { employmentV2: true });
    await dbPool.query(
      "update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'full_time', current_employment_type = 'part_time' where applicant_id = $1",
      [applicant.applicantId],
    );
    await dbPool.query("update public.applicants set status = 'submitted', submitted_at = now() where id = $1", [
      applicant.applicantId,
    ]);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Art der Nebenbeschäftigung", { exact: true })).toBeVisible();
    await expect(page.getByText("Vollzeit", { exact: true })).toBeVisible();
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    expect((await stored(dbPool, applicant.applicantId)).name).toBeNull();
  });
});
