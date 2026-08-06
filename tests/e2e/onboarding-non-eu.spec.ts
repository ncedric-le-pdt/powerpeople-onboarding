import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  fillPersonalDataStep,
  fillAddressStep,
  fillEmploymentStep,
  fillBankTaxStep,
  fillAdditionalInfoStep,
  clickSaveAndContinue,
} from "../helpers/e2e/forms";
import { uploadInputFor } from "../helpers/e2e/documents";
import {
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmployment,
  saveValidBankDetails,
  saveValidAdditionalInfo,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// Ticket 5.12.5 section 7: complete non-EU applicant journey (Kamerun)
// through the real browser, plus a focused permit-combination matrix
// seeded via the real RPCs directly (not by repeating the entire
// 8-step journey four times — "where practical" per the ticket).
test.describe("Non-EU applicant journey (Kamerun)", () => {
  test("completes onboarding with both permits, uploads a permit document, and submits", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}`);
    await page.getByRole("link", { name: "Weiter" }).click();

    await fillPersonalDataStep(page, {
      firstName: "Jean",
      lastName: "Testperson",
      dateOfBirth: "1992-03-10",
      nationality: "Kamerun",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/address$`));

    await fillAddressStep(page, {
      street: "Beispielweg",
      houseNumber: "7",
      postalCode: "80331",
      city: "München",
      country: "Deutschland",
      contactPhone: "+49 89 1234567",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));

    await fillEmploymentStep(page, {
      currentStatus: "Beschäftigt",
      desiredStartDate: "2027-01-01",
      hasSecondaryEmployment: "Nein",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    await fillBankTaxStep(page, {
      accountHolder: "Jean Testperson",
      iban: "DE89370400440532013000",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/additional-info$`));

    // Non-EU: permit questions are required.
    await expect(page.getByLabel(/gültigen Aufenthaltstitel/)).toBeVisible();
    await expect(page.getByLabel(/gültige Arbeitserlaubnis/)).toBeVisible();
    await fillAdditionalInfoStep(page, {
      insuranceType: "Gesetzlich versichert",
      insuranceStatus: "Selbst versichert",
      providerName: "AOK",
      hasResidencePermit: "Ja",
      hasWorkPermit: "Ja",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/documents$`));

    // Identity document is EU-only — must be absent. Both permit
    // documents apply since both permits were answered "Ja".
    await expect(page.getByRole("heading", { name: "Ausweisdokument" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Aufenthaltstitel" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Arbeitserlaubnis" })).toBeVisible();

    await uploadInputFor(page, "Aufenthaltstitel").setInputFiles({
      name: "e2e-residence-permit.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await expect(page.getByText("e2e-residence-permit.png")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/review$`));

    // Non-EU: permit rows shown in Review.
    await expect(page.getByText("Gültiger Aufenthaltstitel")).toBeVisible();
    await expect(page.getByText("Gültige Arbeitserlaubnis")).toBeVisible();

    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass meine Angaben vollständig und richtig sind." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page.getByRole("checkbox", { name: /Allgemeinen Geschäftsbedingungen/ }).check();
    await page
      .getByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      })
      .check();
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();

    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });
  });

  test("the residence-permit answer is required", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);
    await page.getByLabel("Versicherungsart", { exact: false }).selectOption({ label: "Gesetzlich versichert" });
    await page.getByLabel("Versicherungsstatus", { exact: false }).selectOption({ label: "Selbst versichert" });
    await page.getByLabel("Name der Krankenkasse", { exact: false }).fill("AOK");
    await page.getByLabel(/gültige Arbeitserlaubnis/).selectOption({ label: "Nein" });
    await page.getByRole("button", { name: "Speichern und weiter" }).click();

    await expect(
      page.getByText("Bitte geben Sie an, ob Sie einen Aufenthaltstitel besitzen."),
    ).toBeVisible();
  });

  test("the work-permit answer is required", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);
    await page.getByLabel("Versicherungsart", { exact: false }).selectOption({ label: "Gesetzlich versichert" });
    await page.getByLabel("Versicherungsstatus", { exact: false }).selectOption({ label: "Selbst versichert" });
    await page.getByLabel("Name der Krankenkasse", { exact: false }).fill("AOK");
    await page.getByLabel(/gültigen Aufenthaltstitel/).selectOption({ label: "Nein" });
    await page.getByRole("button", { name: "Speichern und weiter" }).click();

    await expect(
      page.getByText("Bitte geben Sie an, ob Sie eine Arbeitserlaubnis besitzen."),
    ).toBeVisible();
  });

  // Permit-combination matrix, seeded via the real RPCs directly rather
  // than repeating the full 8-step browser journey four times — only
  // the Documents page's requirement applicability (real, page-owned
  // logic, not something a component test can reach) is verified live
  // in the browser for each combination.
  const permitCombinations: {
    label: string;
    hasResidencePermit: boolean;
    hasWorkPermit: boolean;
    expectResidenceDoc: boolean;
    expectWorkDoc: boolean;
  }[] = [
    { label: "neither permit", hasResidencePermit: false, hasWorkPermit: false, expectResidenceDoc: false, expectWorkDoc: false },
    { label: "residence permit only", hasResidencePermit: true, hasWorkPermit: false, expectResidenceDoc: true, expectWorkDoc: false },
    { label: "work permit only", hasResidencePermit: false, hasWorkPermit: true, expectResidenceDoc: false, expectWorkDoc: true },
    { label: "both permits", hasResidencePermit: true, hasWorkPermit: true, expectResidenceDoc: true, expectWorkDoc: true },
  ];

  for (const combo of permitCombinations) {
    test(`document applicability for ${combo.label}`, async ({
      page,
      context,
      baseURL,
      serviceClient,
      tracker,
    }) => {
      const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
      tracker.track(applicant.applicantId);

      expectRpcSuccess(
        await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }),
      );
      expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
      expectRpcSuccess(await saveValidEmployment(serviceClient, applicant.applicantId));
      expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
      expectRpcSuccess(
        await saveValidAdditionalInfo(serviceClient, applicant.applicantId, {
          hasResidencePermit: combo.hasResidencePermit,
          hasWorkPermit: combo.hasWorkPermit,
        }),
      );

      await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);

      // Identity document never applies to a non-EU applicant, regardless
      // of permit answers.
      await expect(page.getByRole("heading", { name: "Ausweisdokument" })).toHaveCount(0);

      const residenceHeading = page.getByRole("heading", { name: "Aufenthaltstitel" });
      const workHeading = page.getByRole("heading", { name: "Arbeitserlaubnis" });
      await expect(residenceHeading).toHaveCount(combo.expectResidenceDoc ? 1 : 0);
      await expect(workHeading).toHaveCount(combo.expectWorkDoc ? 1 : 0);
    });
  }
});
