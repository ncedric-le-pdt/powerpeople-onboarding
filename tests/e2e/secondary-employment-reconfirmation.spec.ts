import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { completeEuApplicantProfile } from "../helpers/applicant-fixtures";
import { createSubmittedApplicant } from "../helpers/staff-edit-fixtures";

// The Nebenbeschäftigung question was reworded ("Üben Sie aktuell eine Nebenbeschäftigung aus?"). A stored Ja from
// before may have meant a main employment, so an in-progress applicant has to answer the revised question before
// submitting; an existing Nein is left alone; submitted records keep their answer and are only flagged for staff.

const SAVE = { name: "Speichern und weiter" };
const SUBMIT = { name: "Angaben verbindlich absenden" };
const NOTICE = /Wir haben diese Frage präzisiert/;
const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

const secondarySelect = (page: Page) => page.getByLabel(/Üben Sie aktuell eine Nebenbeschäftigung aus/);

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Nebenbeschäftigung reconfirmation", () => {
  test("an old Ja is kept as stored but must be answered again: Review is blocked, the form shows no preselection, Nein resolves it", async ({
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
      `update public.applicant_profiles
          set has_secondary_employment = true, secondary_employment_type = 'mini_job',
              secondary_employer_name = 'Nebenjob GmbH', secondary_employment_confirmed_at = null
        where applicant_id = $1`,
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toBeVisible();
    await expect(page.getByRole("button", SUBMIT)).toBeDisabled();
    // The stored answer is shown as stored - nothing was changed.
    await expect(page.getByText("Aktuelle Nebenbeschäftigung", { exact: true })).toBeVisible();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(page.getByText(NOTICE)).toBeVisible();
    await expect(secondarySelect(page)).toHaveValue("");

    // The stored row is untouched until the applicant answers.
    const before = await dbPool.query(
      "select has_secondary_employment as ja, secondary_employment_confirmed_at as m from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(before.rows[0]).toEqual({ ja: true, m: null });

    // Saving without an answer is refused.
    await page.getByRole("button", SAVE).click();
    await expect(page.getByText("Bitte geben Sie an, ob Sie aktuell eine Nebenbeschäftigung ausüben.")).toBeVisible();

    await secondarySelect(page).selectOption({ label: "Nein" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    const after = await dbPool.query(
      "select has_secondary_employment as ja, secondary_employment_confirmed_at as m from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(after.rows[0].ja).toBe(false);
    expect(after.rows[0].m).not.toBeNull();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByRole("button", SUBMIT)).toBeEnabled();
  });

  test("answering Ja again with the details confirms it", async ({ page, context, baseURL, serviceClient, dbPool, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeEuApplicantProfile(serviceClient, applicant.applicantId, { employmentV2: true });
    await dbPool.query(
      `update public.applicant_profiles
          set has_secondary_employment = true, secondary_employment_type = 'mini_job',
              secondary_employer_name = 'Nebenjob GmbH', secondary_employment_confirmed_at = null
        where applicant_id = $1`,
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await secondarySelect(page).selectOption({ label: "Ja" });
    await page.getByLabel("Art der bestehenden Beschäftigung", { exact: false }).selectOption({ label: "Minijob" });
    await page.getByLabel(/^Name des Arbeitgebers \/ Ausbildungsbetriebs/).fill("Nebenjob GmbH");
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    const stored = await dbPool.query(
      "select has_secondary_employment as ja, secondary_employment_confirmed_at as m from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(stored.rows[0].ja).toBe(true);
    expect(stored.rows[0].m).not.toBeNull();
  });

  test("an existing Nein is not asked again", async ({ page, context, baseURL, serviceClient, dbPool, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeEuApplicantProfile(serviceClient, applicant.applicantId, { employmentV2: true });
    await dbPool.query(
      "update public.applicant_profiles set has_secondary_employment = false, secondary_employment_confirmed_at = null where applicant_id = $1",
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(page.getByText(NOTICE)).toHaveCount(0);
    await expect(secondarySelect(page)).toHaveValue("no");
    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByRole("button", SUBMIT)).toBeEnabled();
  });

  test("Office sees a submitted old Ja flagged as the earlier question, a Nein plainly", async ({ page, serviceClient, dbPool, tracker }) => {
    const applicantId = await createSubmittedApplicant(serviceClient, tracker);
    await dbPool.query(
      `update public.applicant_profiles
          set has_secondary_employment = true, secondary_employment_type = 'mini_job',
              secondary_employer_name = 'Nebenjob GmbH', secondary_employment_confirmed_at = null
        where applicant_id = $1`,
      [applicantId],
    );
    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    const row = page.getByText("Aktuelle Nebenbeschäftigung", { exact: true }).locator("..");
    await expect(row).toContainText("Ja (frühere Fragestellung, nicht bestätigt)");

    await dbPool.query(
      "update public.applicant_profiles set has_secondary_employment = false, secondary_employment_type = null, secondary_employer_name = null where applicant_id = $1",
      [applicantId],
    );
    await page.goto(`/office/applicants/${applicantId}`);
    await expect(row).toContainText("Nein");
    await expect(row).not.toContainText("frühere Fragestellung");
  });
});
