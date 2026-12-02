import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { uploadInputFor, replaceInputFor } from "../helpers/e2e/documents";
import {
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmployment,
  saveValidEmploymentV2,
  saveValidBankDetails,
  saveValidAdditionalInfo,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function tinyPng(name: string) {
  return { name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") };
}

// Ticket 5.12.5 section 9: document upload lifecycle against real local
// Supabase Storage. Every applicant is seeded up through Additional
// Information via the real RPCs (never a direct INSERT), then the
// Documents page itself is driven entirely through the real browser.
async function seedToDocuments(
  serviceClient: Parameters<typeof saveValidPersonalData>[0],
  applicantId: string,
  currentStatus?: "university_student",
) {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
  expectRpcSuccess(
    await saveValidEmploymentV2(serviceClient, applicantId, {
      desiredStartDate: "2027-01-01",
      ...(currentStatus ? { currentStatus } : {}),
    }),
  );
  expectRpcSuccess(await saveValidBankDetails(serviceClient, applicantId));
  expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId));
}

// Since Ticket P1 retired identity_document, an EU applicant's Documents
// page holds exactly one document: Infektionsschutzbelehrung, behind its
// "Jetzt hochladen / Überspringen" choice. It is the document these
// lifecycle tests drive.
const INFECTION = "Infektionsschutzbelehrung";

async function uploadInfection(page: Page, file: ReturnType<typeof tinyPng>) {
  await page.getByRole("button", { name: "Jetzt hochladen" }).click();
  await uploadInputFor(page, INFECTION).setInputFiles(file);
}

test.describe("Document upload lifecycle", () => {
  test("an EU applicant is never asked for an Ausweis/Pass (Ticket P1)", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await expect(page.getByRole("heading", { name: INFECTION })).toBeVisible();
    await expect(page.getByText(/Ausweis|Reisepass|Personalausweis/)).toHaveCount(0);
  });

  test("uploads a required document and it appears with status Hochgeladen", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-document.png"));

    await expect(page.getByText("e2e-document.png")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Hochgeladen", { exact: true })).toBeVisible();
  });

  test("a file that is not what its name says is refused with a German explanation and not kept", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, {
      name: "scan.png",
      mimeType: "image/png",
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
    });

    await expect(page.getByText(/Der Inhalt der Datei passt nicht zum Dateityp/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/speichern oder fotografieren Sie das Dokument neu/)).toBeVisible();
    await expect(page.getByText("scan.png")).toHaveCount(0);
    await expect(page.getByText("Hochgeladen", { exact: true })).toHaveCount(0);

    // The same applicant can still upload a real file afterwards.
    await uploadInputFor(page, INFECTION).setInputFiles(tinyPng("echt.png"));
    await expect(page.getByText("echt.png")).toBeVisible({ timeout: 15_000 });
  });

  test("download opens the signed URL in a new tab", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-document.png"));
    await expect(page.getByText("e2e-document.png")).toBeVisible({ timeout: 15_000 });

    // createSignedUrl(..., { download: true }) sets Content-Disposition:
    // attachment, so the new tab performs a real file download rather
    // than a page navigation — there is no reliable "loaded" URL to
    // assert on for that tab. The durable, testable signal is the pair
    // of things the component's own inline comment says this exists to
    // guarantee: a new tab actually opens (synchronously, inside the
    // click's own user-gesture window), and the main Documents page
    // itself never navigates away.
    const pageCountBefore = context.pages().length;
    const mainUrlBefore = page.url();
    await page.getByRole("button", { name: "Herunterladen" }).click();
    await expect.poll(() => context.pages().length).toBe(pageCountBefore + 1);
    expect(page.url()).toBe(mainUrlBefore);
  });

  test("replace swaps the file without going through the new-upload flow", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-original.png"));
    await expect(page.getByText("e2e-original.png")).toBeVisible({ timeout: 15_000 });

    await replaceInputFor(page, INFECTION).setInputFiles(tinyPng("e2e-replacement.png"));
    await expect(page.getByText("e2e-replacement.png")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("e2e-original.png")).toHaveCount(0);
  });

  test("remove asks for confirmation and, once confirmed, supersedes the document", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-to-remove.png"));
    await expect(page.getByText("e2e-to-remove.png")).toBeVisible({ timeout: 15_000 });

    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Entfernen" }).click();

    await expect(page.getByText("e2e-to-remove.png")).toHaveCount(0, { timeout: 15_000 });
    // A fresh upload control is available again for the same requirement.
    await expect(uploadInputFor(page, INFECTION)).toBeVisible();
  });

  test("cancelling the removal confirmation performs no action", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-keep.png"));
    await expect(page.getByText("e2e-keep.png")).toBeVisible({ timeout: 15_000 });

    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: "Entfernen" }).click();

    // Still there — nothing was superseded.
    await page.waitForTimeout(500);
    await expect(page.getByText("e2e-keep.png")).toBeVisible();
  });

  test("a rejected document shows its rejection reason", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-rejected.png"));
    await expect(page.getByText("e2e-rejected.png")).toBeVisible({ timeout: 15_000 });

    // No applicant-facing RPC exists to reject a document — that is an
    // office/admin action outside this app's own UI. Simulating it via
    // direct SQL mirrors the same "no RPC can create this state"
    // pattern already used in the DB integration suite.
    await dbPool.query(
      `update public.applicant_documents
       set status = 'rejected', rejected_at = now(), rejection_reason = 'Bild ist unleserlich.'
       where applicant_id = $1 and original_filename = 'e2e-rejected.png'`,
      [applicant.applicantId],
    );

    await page.reload();
    await expect(page.getByText("Abgelehnt")).toBeVisible();
    await expect(page.getByText("Grund: Bild ist unleserlich.")).toBeVisible();
  });

  test("submitted/read-only mode hides upload, replace, and remove controls", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-locked.png"));
    await expect(page.getByText("e2e-locked.png")).toBeVisible({ timeout: 15_000 });

    await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [
      applicant.applicantId,
    ]);
    await page.reload();

    await expect(
      page.getByText("Diese Bewerbung wurde bereits eingereicht. Änderungen an Dokumenten sind nicht mehr möglich."),
    ).toBeVisible();
    await expect(page.getByLabel(/auswählen/)).toHaveCount(0);
    await expect(page.getByLabel(/ersetzen/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Entfernen" })).toHaveCount(0);
    // Download remains available in read-only mode.
    await expect(page.getByRole("button", { name: "Herunterladen" })).toBeVisible();
  });

  test("maxFiles enforcement hides the new-upload control once the limit is reached", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    // Infektionsschutzbelehrung allows exactly 1 file.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-first.png"));
    await expect(page.getByText("e2e-first.png")).toBeVisible({ timeout: 15_000 });

    await expect(uploadInputFor(page, INFECTION)).toHaveCount(0);
    // Replace remains available even at the limit.
    await expect(replaceInputFor(page, INFECTION).first()).toBeVisible();
  });

  test("a superseded document does not render as current", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-superseded.png"));
    await expect(page.getByText("e2e-superseded.png")).toBeVisible({ timeout: 15_000 });

    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Entfernen" }).click();
    await expect(page.getByText("e2e-superseded.png")).toHaveCount(0, { timeout: 15_000 });

    await page.reload();
    await expect(page.getByText("e2e-superseded.png")).toHaveCount(0);
  });

  test("no storage path, applicant ID, or raw token appears anywhere in the DOM", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-security.png"));
    await expect(page.getByText("e2e-security.png")).toBeVisible({ timeout: 15_000 });

    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain(applicant.applicantId);
    expect(bodyText).not.toContain(applicant.resumeToken);
    expect(bodyText).not.toMatch(/applicants\//);
  });

  // Ticket 5.13.1: "Optionale Dokumente" is removed entirely — even for
  // a school_student applicant, whose school_certificate requirement
  // exists server-side but is excluded from this page (it's managed on
  // Employment instead, EMPLOYMENT_MANAGED_DOCUMENT_TYPES) and would
  // previously have been the one thing ever populating that section.
  test("Optionale Dokumente is completely absent, even for an applicant with a certificate requirement", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
    expectRpcSuccess(
      await saveValidEmployment(serviceClient, applicant.applicantId, {
        currentStatus: "school_student",
        desiredStartDate: "2027-01-01",
        hasSecondaryEmployment: false,
      }),
    );
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);

    await expect(page.getByRole("heading", { name: "Erforderliche Dokumente" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Optionale Dokumente" })).toHaveCount(0);
    await expect(page.getByText("Optionale Dokumente")).toHaveCount(0);
    // The certificate itself never appears here at all — it's managed
    // exclusively on the Employment step.
    await expect(page.getByRole("heading", { name: "Schulbescheinigung" })).toHaveCount(0);
  });
});

// Mannheim pilot ticket: Infektionsschutzbelehrung gets the same
// Jetzt/Später-style skip gate as school_certificate etc. ("Überspringen"
// wording), plus an external link to complete it online.
test.describe("Infektionsschutzbelehrung — skip and external link", () => {
  test("Überspringen is visible, skipping does not mark the document uploaded, and upload remains available afterward", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);

    const infectionHeading = page.getByRole("heading", { name: "Infektionsschutzbelehrung" });
    const infectionRow = infectionHeading.locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]");
    await expect(infectionRow.getByRole("button", { name: "Überspringen" })).toBeVisible();

    await infectionRow.getByRole("button", { name: "Überspringen" }).click();

    await expect(infectionRow.getByText("Sie können Infektionsschutzbelehrung jederzeit nachreichen.")).toBeVisible();
    await expect(infectionRow.getByText("Hochgeladen", { exact: true })).toHaveCount(0);

    // Still able to upload right away after skipping.
    await expect(uploadInputFor(page, "Infektionsschutzbelehrung")).toBeVisible();
    await uploadInputFor(page, "Infektionsschutzbelehrung").setInputFiles(tinyPng("e2e-infection.png"));
    await expect(page.getByText("e2e-infection.png")).toBeVisible({ timeout: 15_000 });
  });

  test("the external link has the exact confirmed URL and opens safely in a new tab", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);

    const link = page.getByRole("link", { name: "Noch keine Infektionsbelehrung? Online durchführen" });
    await expect(link).toHaveAttribute("href", "https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung");
    await expect(link).toHaveAttribute("target", "_blank");
    const rel = await link.getAttribute("rel");
    expect(rel).toContain("noopener");
    expect(rel).toContain("noreferrer");

    // Clicking it opens a new tab, pointing at the confirmed URL, without
    // navigating the onboarding page away. The external site is replaced by
    // a local stub: the test is about OUR link (URL, target, rel), and must
    // not depend on www.dein-gesundheitszeugnis.de being reachable or quick to answer — a
    // popup whose first navigation hangs is not yet registered by the
    // browser context, which made this test fail whenever the site was slow.
    const requested: string[] = [];
    await context.route("https://www.dein-gesundheitszeugnis.de/**", async (route) => {
      requested.push(route.request().url());
      await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Infektionsschutzbelehrung (Test)</title>" });
    });
    const mainUrlBefore = page.url();
    const [popup] = await Promise.all([context.waitForEvent("page"), link.click()]);
    await popup.waitForLoadState();

    expect(popup.url()).toBe("https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung");
    expect(requested).toContain("https://www.dein-gesundheitszeugnis.de/products/infektionsschutz-erstbelehrung");
    // noopener: the new tab has no handle back to the onboarding page.
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    expect(page.url()).toBe(mainUrlBefore);
    expect(page.isClosed()).toBe(false);
  });
});

// Mannheim pilot ticket: a second, in-place chance to upload a document
// skipped earlier, directly on Review — reusing the exact same upload
// component/actions as the Documents page (no separate backend).
test.describe("Review — Dokumente jetzt hochladen", () => {
  test("reveals upload controls only for missing documents, and existing Bearbeiten still navigates away", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId, "university_student");

    // Infektionsschutzbelehrung uploaded on the real Documents page first,
    // so Review has one satisfied and one still-missing requirement (the
    // Employment-managed Immatrikulationsbescheinigung).
    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInfection(page, tinyPng("e2e-review-infection.png"));
    await expect(page.getByText("e2e-review-infection.png")).toBeVisible({ timeout: 15_000 });

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);

    const documentsSection = page.locator("section", { hasText: "Dokumente" }).first();
    await expect(documentsSection.getByRole("link", { name: "Bearbeiten" })).toHaveAttribute(
      "href",
      `/onboarding/${applicant.resumeTokenId}/documents`,
    );

    await documentsSection.getByRole("button", { name: "Dokumente jetzt hochladen" }).click();

    // infection_protection_instruction already has an active document —
    // no redundant upload opportunity for it here.
    await expect(
      page.getByText("Möchten Sie Infektionsschutzbelehrung jetzt hochladen oder später nachreichen?"),
    ).toHaveCount(0);
    await expect(uploadInputFor(page, INFECTION)).toHaveCount(0);
    // The enrollment certificate is still missing — its gated upload
    // opportunity appears.
    await expect(
      page.getByText("Möchten Sie Immatrikulationsbescheinigung jetzt hochladen oder später nachreichen?"),
    ).toBeVisible();
    await expect(page.getByText(/Ausweis|Reisepass/)).toHaveCount(0);

    // Existing Bearbeiten link is untouched — still navigates to the
    // full Documents page.
    await documentsSection.getByRole("link", { name: "Bearbeiten" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/documents$`));
  });

  test("a successful upload from Review updates the state, and the applicant can still submit without uploading anything new", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId, "university_student");

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);

    const documentsSection = page.locator("section", { hasText: "Dokumente" }).first();
    await documentsSection.getByRole("button", { name: "Dokumente jetzt hochladen" }).click();

    // Upload the Infektionsschutzbelehrung inline from Review.
    const infectionPrompt = page
      .getByText("Möchten Sie Infektionsschutzbelehrung jetzt hochladen oder später nachreichen?")
      .locator("xpath=..");
    await infectionPrompt.getByRole("button", { name: "Jetzt hochladen" }).click();
    await uploadInputFor(page, INFECTION).setInputFiles(tinyPng("e2e-review-inline.png"));
    await expect(page.getByText("e2e-review-inline.png")).toBeVisible({ timeout: 15_000 });
    // Once uploaded it no longer offers a redundant upload control.
    await expect(uploadInputFor(page, INFECTION)).toHaveCount(0);

    // Deliberately leave the Immatrikulationsbescheinigung unaddressed and
    // submit anyway — the new Review upload opportunity must never
    // newly block submission.
    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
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
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();

    await expect(
      page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt."),
    ).toBeVisible({ timeout: 15_000 });
  });
});
