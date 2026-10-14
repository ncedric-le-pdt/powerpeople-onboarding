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
import { uploadSideInputFor } from "../helpers/e2e/documents";
import { saveValidPersonalData } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { maskTrailing4 } from "@/lib/utils/masking";

// Non-EU applicant journey (Kamerun) through the real browser. UX
// refinement ticket, Change 3: the old "Besitzen Sie einen gültigen
// Aufenthaltstitel?" / "...eine gültige Arbeitserlaubnis?" yes/no
// questions are gone — replaced by two date fields ("... gültig bis"),
// each immediately followed by its own inline upload with an explicit
// "Jetzt hochladen" / "Später hochladen" choice. Both are entirely
// optional/non-blocking and live on the Additional Info step itself
// (not the Documents step, which no longer shows either document type
// at all for a non-EU applicant — see the Documents-step test below).
test.describe("Non-EU applicant journey (Kamerun)", () => {
  test("completes onboarding with one permit uploaded now and the other deferred, then submits", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}`);
    await page.getByRole("link", { name: "Onboarding starten" }).click();

    await fillPersonalDataStep(page, {
      firstName: "Jean",
      lastName: "Testperson",
      dateOfBirth: "1992-03-10",
      placeOfBirth: "Douala",
      countryOfBirth: "Kamerun",
      nationality: "Kamerun",
      salutation: "Frau",
      gender: "Männlich",
      maritalStatus: "Ledig / Sonstiges",
      branch: "Mannheim",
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
      currentStatus: "Werkstudent",
      currentEmployerName: "Werk AG",
      desiredStartDate: "2027-01-01",
      hasSecondaryEmployment: "Nein",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    // Sozialversicherungsnummer (Ticket P1-A2): a wrong check digit is
    // rejected in place; a valid number typed with spaces and a
    // lowercase letter is accepted and stored normalized.
    await fillBankTaxStep(page, {
      accountHolder: "Jean Testperson",
      iban: "DE89370400440532013000",
      socialSecurityNumber: "65170839J004",
    });
    await clickSaveAndContinue(page);
    await expect(page.getByText("Bitte geben Sie eine gültige Sozialversicherungsnummer ein.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    await page.getByLabel("Sozialversicherungsnummer").fill("65 170839 j 003");
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/additional-info$`));

    // Non-EU: both permit date fields and their inline uploads are
    // present, and neither yes/no question exists any more.
    await expect(page.getByLabel("Aufenthaltstitel gültig bis", { exact: false })).toBeVisible();
    await expect(page.getByLabel("Arbeitserlaubnis gültig bis", { exact: false })).toBeVisible();
    await expect(page.getByLabel(/gültigen Aufenthaltstitel/)).toHaveCount(0);
    await expect(page.getByLabel(/gültige Arbeitserlaubnis/)).toHaveCount(0);

    await fillAdditionalInfoStep(page, {
      insuranceType: "Gesetzlich versichert",
      insuranceStatus: "Selbst versichert",
      providerName: "AOK",
      residencePermitValidUntil: "2028-01-01",
    });

    // Aufenthaltstitel renders first on the page — its "Jetzt hochladen"
    // is the first of the two matching buttons. Choose it and upload
    // immediately.
    await page.getByRole("button", { name: "Jetzt hochladen" }).first().click();
    await uploadSideInputFor(page, "Aufenthaltstitel", "Vorderseite").setInputFiles({
      name: "e2e-residence-permit.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await expect(page.getByText("e2e-residence-permit.png")).toBeVisible({ timeout: 15_000 });

    // Arbeitserlaubnis is now the only row still awaiting a choice —
    // choose "Später hochladen" (no date, no upload) and confirm
    // onboarding can still continue past this step.
    await page.getByRole("button", { name: "Später hochladen" }).click();
    await expect(page.getByText("Sie können Arbeitserlaubnis jederzeit nachreichen.")).toBeVisible();

    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/documents$`));

    // Identity document is EU-only — must be absent. Neither permit type
    // appears here any more; both now live on Additional Info.
    await expect(page.getByRole("heading", { name: "Ausweisdokument" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Aufenthaltstitel" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Arbeitserlaubnis" })).toHaveCount(0);

    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/review$`));

    // Review shows the Sozialversicherungsnummer masked, never in full.
    await expect(page.getByText("Sozialversicherungsnummer")).toBeVisible();
    await expect(page.getByText(maskTrailing4("65170839J003"))).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain("65170839J003");

    // Review shows only the permit date that was actually supplied.
    await expect(page.getByText("Aufenthaltstitel gültig bis")).toBeVisible();
    await expect(page.getByText("01.01.2028")).toBeVisible();
    await expect(page.getByText("Arbeitserlaubnis gültig bis")).toHaveCount(0);

    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page
      .getByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      })
      .check();
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();

    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });

    // Submitted read-only view still masks it; the database holds the
    // normalized compact form.
    await expect(page.getByText(maskTrailing4("65170839J003"))).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain("65170839J003");
    const { data: storedProfile } = await serviceClient
      .from("applicant_profiles")
      .select("social_security_number")
      .eq("applicant_id", applicant.applicantId)
      .single();
    expect(storedProfile?.social_security_number).toBe("65170839J003");
  });

  test("neither permit date is required — Additional Info can be saved with both left empty", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);
    await fillAdditionalInfoStep(page, {
      insuranceType: "Gesetzlich versichert",
      insuranceStatus: "Selbst versichert",
      providerName: "AOK",
    });
    await page.getByRole("button", { name: "Speichern und weiter" }).click();

    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/documents$`));
  });

  // Document applicability for a non-EU applicant no longer varies by
  // any prior yes/no answer (UX refinement ticket, Change 3) — both
  // residence_permit and work_permit are seeded unconditionally, and
  // neither is ever shown on the Documents step (both moved to
  // Additional Info). This single test replaces the old four-combination
  // matrix, which tested a concept that no longer exists.
  test("Documents step never shows Ausweisdokument, Aufenthaltstitel, or Arbeitserlaubnis for a non-EU applicant", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);

    await expect(page.getByRole("heading", { name: "Ausweisdokument" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Aufenthaltstitel" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Arbeitserlaubnis" })).toHaveCount(0);
  });
});
