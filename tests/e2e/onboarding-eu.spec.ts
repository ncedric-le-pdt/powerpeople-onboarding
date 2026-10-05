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
import { maskTrailing4 } from "@/lib/utils/masking";

// Ticket 5.12.5 section 6: complete EU applicant journey through the
// real browser, against the isolated local Supabase stack only. One
// long, ordered test (not several independent ones) — each step's
// assertions depend on the previous step's save having actually
// persisted, exactly like a real applicant's session would.
test.describe("EU applicant journey (Deutschland)", () => {
  test("completes onboarding from Welcome through a successful, read-only submission", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);

    // --- Welcome ---------------------------------------------------
    await page.goto(`/onboarding/${applicant.resumeTokenId}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "Willkommen bei PowerPeople" }),
    ).toBeVisible();
    await expect(page.getByText("Schritt 1 von 8")).toBeVisible();
    await page.getByRole("link", { name: "Onboarding starten" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/personal-data$`));

    // --- Personal Data -----------------------------------------------
    await expect(page.getByRole("heading", { level: 1, name: "Persönliche Angaben" })).toBeVisible();
    await fillPersonalDataStep(page, {
      firstName: "Anaïs",
      lastName: "Testperson",
      dateOfBirth: "1990-05-15",
      placeOfBirth: "Berlin",
      countryOfBirth: "Deutschland",
      nationality: "Deutschland",
      salutation: "Frau",
      gender: "Männlich",
      maritalStatus: "Ledig",
      branch: "Mannheim",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/address$`));

    // --- Address -------------------------------------------------------
    await fillAddressStep(page, {
      street: "Musterstraße",
      houseNumber: "12a",
      postalCode: "10115",
      city: "Berlin",
      country: "Deutschland",
      contactPhone: "+49 151 23456789",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));

    // --- Employment (normal, non-student status) ------------------------
    await fillEmploymentStep(page, {
      currentStatus: "Beschäftigt",
      desiredStartDate: "2027-01-01",
      hasSecondaryEmployment: "Nein",
    });
    // No certificate upload block for a non-student status.
    await expect(page.getByText(/Schulbescheinigung|Immatrikulationsbescheinigung/)).toHaveCount(0);
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    // --- Bank/Tax --------------------------------------------------------
    // Sozialversicherungsnummer (Ticket P1-A2) is present, not marked
    // required, and described as optional.
    const socialSecurityNumberInput = page.getByLabel("Sozialversicherungsnummer");
    await expect(socialSecurityNumberInput).toBeVisible();
    await expect(socialSecurityNumberInput).not.toHaveAttribute("aria-required", "true");
    await expect(page.getByText(/^Optional\. Die 12-stellige Nummer/)).toBeVisible();
    await fillBankTaxStep(page, {
      accountHolder: "Anaïs Testperson",
      iban: "DE89370400440532013000",
      // Tax ID and Sozialversicherungsnummer deliberately left empty — optional.
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/additional-info$`));

    // --- Additional Information (EU: no manual EU question, no permits) --
    await expect(page.getByText(/EU-Bürger/i)).toHaveCount(0);
    await expect(page.getByLabel(/Aufenthaltstitel/)).toHaveCount(0);
    await expect(page.getByLabel(/Arbeitserlaubnis/)).toHaveCount(0);
    await fillAdditionalInfoStep(page, {
      insuranceType: "Gesetzlich versichert",
      insuranceStatus: "Selbst versichert",
      providerName: "AOK",
    });
    await clickSaveAndContinue(page);
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/documents$`));

    // --- Documents: the infection-protection instruction is the only
    // required document for an EU applicant — no Ausweis/Pass since
    // Ticket P1. ---------------------------------------------------------
    await expect(page.getByRole("heading", { name: "Infektionsschutzbelehrung" })).toBeVisible();
    await expect(page.getByText(/Ausweis|Reisepass|Personalausweis/)).toHaveCount(0);
    await page.getByRole("button", { name: "Jetzt hochladen" }).click();
    await uploadInputFor(page, "Infektionsschutzbelehrung").setInputFiles({
      name: "e2e-infection.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    });
    // The transient "Erfolgreich hochgeladen" status can retire before an
    // assertion catches it (it clears the moment the row's own refreshed
    // props confirm the document — see DocumentUploadRow's
    // displayedUploadPhase comment) — the durable signal is the uploaded
    // file's own row appearing with status "Hochgeladen".
    await expect(page.getByText("e2e-infection.png")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Alle erforderlichen Dokumente wurden hochgeladen.")).toBeVisible();
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/review$`));

    // --- Review ----------------------------------------------------------
    await expect(page.getByRole("heading", { name: "Persönliche Angaben" })).toBeVisible();
    await expect(page.getByText("Anrede", { exact: true })).toBeVisible();
    await expect(page.getByText("Frau", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Adresse und Kontakt" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Beschäftigungsangaben" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Bank- und Steuerangaben" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Weitere Angaben" })).toBeVisible();
    // EU applicant: permit rows must be absent.
    await expect(page.getByText("Gültiger Aufenthaltstitel")).toHaveCount(0);
    await expect(page.getByText("Gültige Arbeitserlaubnis")).toHaveCount(0);
    // Masked IBAN, missing Tax ID placeholder.
    await expect(page.getByText(maskTrailing4("DE89370400440532013000"))).toBeVisible();
    // The (empty) Sozialversicherungsnummer row is still listed.
    await expect(page.getByText("Sozialversicherungsnummer")).toBeVisible();
    await expect(page.getByText("1 von 1 erforderlichen Dokumenten hochgeladen.")).toBeVisible();
    await expect(page.getByText(/Ausweis|Reisepass/)).toHaveCount(0);

    // --- Belehrungen (Ticket 3) — a clearly separate section from the
    // Infektionsschutzbelehrung document row above, real end-to-end:
    // real generation, real private Storage upload, real DB issuance,
    // a real signed URL opened in a new tab. ------------------------
    await expect(page.getByRole("heading", { name: "Belehrungen" })).toBeVisible();
    await expect(page.getByText("Sicherheitsbelehrung")).toBeVisible();
    await expect(page.getByText("Folgebelehrung")).toBeVisible();

    const sicherheitsRow = page.getByRole("listitem").filter({ hasText: "Sicherheitsbelehrung" });
    // The signed URL is opened in a new tab with Content-Disposition:
    // attachment (application/pdf) — Chromium intercepts this as a
    // download rather than a same-tab navigation, so the correct signal
    // is the context's "download" event (same pattern this suite already
    // uses for direct file downloads — see office-batch-export.spec.ts),
    // not a URL change on the popup page itself.
    const [download] = await Promise.all([
      page.context().waitForEvent("download", { timeout: 15_000 }),
      sicherheitsRow.getByRole("button", { name: "Erstellen" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.pdf$/i);
    await expect(sicherheitsRow.getByRole("button", { name: "PDF öffnen / herunterladen" })).toBeVisible({
      timeout: 15_000,
    });

    // Declarations block submission until accepted.
    const submitButton = page.getByRole("button", { name: "Angaben verbindlich absenden" });
    await submitButton.click();
    await expect(
      page.getByText("Bitte bestätigen Sie, dass Ihre Angaben vollständig und richtig sind."),
    ).toBeVisible();

    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass meine Angaben vollständig und richtig sind." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    // A qualifying document (the uploaded identity document) exists, so
    // the authenticity declaration must also be present and required.
    await expect(
      page.getByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      }),
    ).toBeVisible();
    await page
      .getByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      })
      .check();

    await submitButton.click();
    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });

    // Submitted without a Sozialversicherungsnummer: stored as NULL.
    const { data: storedProfile } = await serviceClient
      .from("applicant_profiles")
      .select("social_security_number")
      .eq("applicant_id", applicant.applicantId)
      .single();
    expect(storedProfile?.social_security_number).toBeNull();

    // --- Final state: submitted, read-only, edit links gone --------------
    await expect(page.getByRole("link", { name: "Bearbeiten" })).toHaveCount(0);
    await expect(submitButton).toHaveCount(0);
    await expect(page.getByRole("checkbox")).toHaveCount(0);

    // A fresh navigation to any earlier step must also now be read-only —
    // further mutation attempts are rejected by the RPC's own edit-lock,
    // and each form reflects that instead of allowing another save.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/personal-data`);
    await page.getByLabel("Vorname", { exact: false }).fill("Should Not Save");
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    // Scoped to the app's own <p role="alert"> error element — an
    // unscoped getByRole("alert") also intermittently matches Next.js's
    // own <div role="alert" id="__next-route-announcer__"> a11y live
    // region, causing a strict-mode violation.
    await expect(page.locator('p[role="alert"]')).toBeVisible({ timeout: 10_000 });
  });
});
