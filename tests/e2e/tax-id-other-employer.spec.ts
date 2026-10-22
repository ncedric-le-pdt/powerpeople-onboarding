import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { completeEuApplicantProfile } from "../helpers/applicant-fixtures";
import { fillBankTaxStep } from "../helpers/e2e/forms";

// Steuer-ID follow-up question on the Bank- und Steuerangaben step: mandatory Ja/Nein with no
// default, asked whether or not a Steuer-ID was entered, saved and restored, shown on the Review
// page, and enforced at submission (an unanswered draft is sent back, never turned into Nein).

const SAVE = { name: "Speichern und weiter" };
const SUBMIT = { name: "Angaben verbindlich absenden" };
const QUESTION = /^Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben/;
const IBAN = "DE89370400440532013000";

test.describe("Steuer-ID follow-up question", () => {
  test("the question follows the Steuer-ID, starts unanswered, and cannot be skipped even with an empty Steuer-ID", async ({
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
    const question = page.getByLabel(QUESTION);
    await expect(question).toHaveValue("");
    // The placeholder is a hidden, disabled <option>: assert that it is the selected one, not that it is visible.
    expect(await question.evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent)).toBe("Bitte wählen");

    // The question comes right after the Steuer-ID input.
    const labels = await page.locator("form label").allInnerTexts();
    const taxIndex = labels.findIndex((text) => text.startsWith("Steuer-ID"));
    expect(taxIndex).toBeGreaterThanOrEqual(0);
    expect(labels[taxIndex + 1]).toMatch(/^Haben Sie Ihre Steueridentifikationsnummer/);

    await fillBankTaxStep(page, { accountHolder: "Max Mustermann", iban: IBAN, taxIdProvidedToOtherEmployer: null });
    await page.getByRole("button", SAVE).click();
    await expect(
      page.getByText("Bitte geben Sie an, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben haben."),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    const stored = await dbPool.query(
      "select iban, tax_id_provided_to_other_employer as a from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(stored.rows[0]).toEqual({ iban: null, a: null });
  });

  for (const [label, expected] of [
    ["Ja", true],
    ["Nein", false],
  ] as const) {
    test(`answering ${label} is saved, restored on resume and shown on the Review page`, async ({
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
      await fillBankTaxStep(page, { accountHolder: "Max Mustermann", iban: IBAN, taxIdProvidedToOtherEmployer: label });
      await page.getByRole("button", SAVE).click();
      await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/additional-info$`));

      const stored = await dbPool.query(
        "select tax_id, tax_id_provided_to_other_employer as a from public.applicant_profiles where applicant_id = $1",
        [applicant.applicantId],
      );
      expect(stored.rows[0]).toEqual({ tax_id: null, a: expected });

      await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);
      await expect(page.getByLabel(QUESTION)).toHaveValue(expected ? "yes" : "no");
    });
  }

  test("a complete draft shows the answer on the Review page and can be submitted", async ({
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
      "update public.applicant_profiles set tax_id_provided_to_other_employer = true where applicant_id = $1",
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    const row = page
      .getByText("Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet", { exact: true })
      .locator("..");
    await expect(row).toContainText("Ja");
    await expect(page.getByRole("link", { name: "Steuerangaben ergänzen" })).toHaveCount(0);
    await expect(page.getByRole("button", SUBMIT)).toBeEnabled();
  });

  test("an unanswered in-progress draft is sent back to the step: Absenden is blocked and the answer stays empty (not Nein)", async ({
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
      "update public.applicant_profiles set tax_id_provided_to_other_employer = null where applicant_id = $1",
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByRole("link", { name: "Steuerangaben ergänzen" })).toBeVisible();
    await expect(page.getByRole("button", SUBMIT)).toBeDisabled();
    const row = page
      .getByText("Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet", { exact: true })
      .locator("..");
    await expect(row).toContainText("–");

    await page.getByRole("link", { name: "Steuerangaben ergänzen" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    await expect(page.getByLabel(QUESTION)).toHaveValue("");

    const stored = await dbPool.query(
      "select tax_id_provided_to_other_employer as a from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(stored.rows[0].a).toBeNull();
  });
});
