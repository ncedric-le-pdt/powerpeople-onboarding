import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { uploadInputFor } from "../helpers/e2e/documents";
import {
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmploymentV2,
  saveValidBankDetails,
  saveValidAdditionalInfo,
  createSyntheticApplicant,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
function tinyPng(name: string) {
  return { name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") };
}

async function seedCompleteEuProfile(
  serviceClient: Parameters<typeof saveValidPersonalData>[0],
  applicantId: string,
  currentStatus: "employed" | "school_student" = "employed",
) {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
  expectRpcSuccess(
    await saveValidEmploymentV2(serviceClient, applicantId, {
      currentStatus,
      desiredStartDate: "2027-01-01",
    }),
  );
  expectRpcSuccess(await saveValidBankDetails(serviceClient, applicantId));
  expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId));
  expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}

async function checkBaseDeclarations(page: Page) {
  await page
    .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
    .check();
  await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
}

test.describe("Review and submission", () => {
  test("the school certificate appears under Erforderliche Dokumente on Review even before upload, never under Zusätzliche Dokumente (Ticket 5.13.1)", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId, "school_student");

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    // "Zusätzliche Dokumente" is now permanently unreachable (Ticket
    // 5.13.1) — the only optional document types in the active catalog
    // (school/university certificates) are visually classified as
    // required, so nothing can ever populate it.
    await expect(page.getByText("Zusätzliche Dokumente")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Prüfen und absenden" })).toBeVisible();
    const requiredSection = page.locator("h3", { hasText: "Erforderliche Dokumente" }).locator("..");
    await expect(requiredSection.getByText("Schulbescheinigung")).toBeVisible();
    // Scoped to the school-certificate's own summary card (identified
    // by its label), not the required section as a whole — identity_
    // document and infection_protection_instruction also show "Kein
    // Dokument hochgeladen." for this fresh applicant.
    const schoolCard = page.getByText("Schulbescheinigung", { exact: true }).locator("..");
    await expect(schoolCard.getByText("Kein Dokument hochgeladen.")).toBeVisible();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByRole("button", { name: "Jetzt hochladen" }).click();
    await uploadInputFor(page, "Schulbescheinigung").setInputFiles(tinyPng("e2e-school-cert.png"));
    await expect(page.getByText("e2e-school-cert.png")).toBeVisible({ timeout: 15_000 });

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Zusätzliche Dokumente")).toHaveCount(0);
    const requiredSectionAfterUpload = page.locator("h3", { hasText: "Erforderliche Dokumente" }).locator("..");
    await expect(requiredSectionAfterUpload.getByText("e2e-school-cert.png")).toBeVisible();
    await expect(requiredSectionAfterUpload.getByText("Hochgeladen", { exact: true })).toBeVisible();
  });

  test("declarations block submission until every required one is accepted", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();

    await expect(
      page.getByText("Bitte bestätigen Sie, dass Ihre Angaben vollständig und richtig sind."),
    ).toBeVisible();
    await expect(
      page.getByText("Bitte bestätigen Sie, dass Sie die Datenschutzerklärung gelesen haben."),
    ).toBeVisible();
    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toHaveCount(0);
  });

  test("the authenticity declaration is absent and not required when no qualifying document exists", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(
      page.getByRole("checkbox", {
        name: /Ich bestätige, dass die von mir hochgeladenen Dokumente vollständig und unverfälscht sind\./,
      }),
    ).toHaveCount(0);

    // Submission succeeds even though no required document was ever
    // uploaded — document completeness is deliberately non-blocking.
    await checkBaseDeclarations(page);
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });
  });

  test("the Datenschutzerklärung link opens the real document in a new tab, and the Review page/form data survives it", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();

    const link = page.getByRole("link", { name: "Datenschutzerklärung" });
    await expect(link).toHaveAttribute("href", "/legal/datenschutz/2026-09-04-v1/Datenschutz.pdf");
    await expect(link).toHaveAttribute("target", "_blank");

    // Chromium's built-in PDF viewer renders in a way that never
    // reliably reaches Playwright's "load"/navigation-settled state, so
    // this only confirms the click actually opened a second tab (proving
    // target="_blank" really takes effect) and separately verifies the
    // linked resource itself — via a plain API request, independent of
    // any browser-tab lifecycle — resolves to the real PDF.
    const [documentTab] = await Promise.all([context.waitForEvent("page"), link.click()]);
    expect(context.pages()).toHaveLength(2);
    await documentTab.close();

    const documentUrl = new URL((await link.getAttribute("href"))!, baseURL).toString();
    const response = await page.request.get(documentUrl);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("application/pdf");

    // The original Review tab, and the applicant's already-entered
    // declaration, must be untouched by opening the document elsewhere.
    await expect(
      page.getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." }),
    ).toBeChecked();
    await expect(page.getByRole("heading", { name: "Prüfen und absenden" })).toBeVisible();
  });

  test("submission is idempotent — submitting a second time changes nothing", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await checkBaseDeclarations(page);
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });

    const { rows: first } = await dbPool.query(
      "select submitted_at from public.applicants where id = $1",
      [applicant.applicantId],
    );

    // The real RPC is idempotent on an already-submitted applicant, but
    // ReviewForm hides its own submit button once isSubmittedState is
    // true — call the RPC directly (still the exact same public RPC the
    // UI itself calls) to prove that safety net independently.
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicant.applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "e2e-test",
      }),
    );

    const { rows: second } = await dbPool.query(
      "select submitted_at from public.applicants where id = $1",
      [applicant.applicantId],
    );
    expect(second[0].submitted_at.getTime()).toBe(first[0].submitted_at.getTime());
  });
});

test.describe("Session and read-only behavior", () => {
  test("direct access to an onboarding route without a valid session is denied", async ({ page }) => {
    await page.goto("/onboarding/00000000-0000-0000-0000-000000000000/personal-data");

    await expect(page.getByRole("heading", { name: "Sitzung nicht verfügbar" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Zurück zum Start" })).toBeVisible();
  });

  test("a session cookie for one applicant does not grant access to another applicant's route", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicantA = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicantA.applicantId);
    const applicantB = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantB.applicantId);

    // Logged in as A, but navigating to B's resumeTokenId.
    await page.goto(`/onboarding/${applicantB.resumeTokenId}/personal-data`);
    await expect(page.getByRole("heading", { name: "Sitzung nicht verfügbar" })).toBeVisible();
  });

  test("an archived applicant sees the in-review notice and no editing controls", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId);
    await dbPool.query("update public.applicants set status = 'archived' where id = $1", [
      applicant.applicantId,
    ]);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(
      page.getByText("Ihre Angaben wurden bereits übermittelt und werden derzeit bearbeitet."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /absenden/ })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Bearbeiten" })).toHaveCount(0);
  });

  test("form mutation attempts after submission are rejected on more than one step", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedCompleteEuProfile(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await checkBaseDeclarations(page);
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });

    // Re-login as the same applicant in a fresh page (the cookie
    // already exists in this context) and try mutating Address.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/address`);
    await page.getByLabel("Stadt", { exact: false }).fill("Should Not Save");
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    // Scoped to the app's own <p role="alert"> error element — an
    // unscoped getByRole("alert") also intermittently matches Next.js's
    // own <div role="alert" id="__next-route-announcer__"> a11y live
    // region, causing a strict-mode violation.
    await expect(page.locator('p[role="alert"]')).toBeVisible({ timeout: 10_000 });

    // And Bank/Tax.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/bank-tax`);
    await page.getByLabel("Kontoinhaber", { exact: false }).fill("Should Not Save Either");
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page.locator('p[role="alert"]')).toBeVisible({ timeout: 10_000 });
  });
});
