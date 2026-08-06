import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { uploadInputFor, replaceInputFor } from "../helpers/e2e/documents";
import {
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmployment,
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
async function seedToDocuments(serviceClient: Parameters<typeof saveValidPersonalData>[0], applicantId: string) {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
  expectRpcSuccess(await saveValidEmployment(serviceClient, applicantId, { desiredStartDate: "2027-01-01" }));
  expectRpcSuccess(await saveValidBankDetails(serviceClient, applicantId));
  expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId));
}

test.describe("Document upload lifecycle", () => {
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-identity.png"));

    await expect(page.getByText("e2e-identity.png")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Hochgeladen", { exact: true })).toBeVisible();
  });

  test("download opens the signed URL in a new tab", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToDocuments(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-identity.png"));
    await expect(page.getByText("e2e-identity.png")).toBeVisible({ timeout: 15_000 });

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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-original.png"));
    await expect(page.getByText("e2e-original.png")).toBeVisible({ timeout: 15_000 });

    await replaceInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-replacement.png"));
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-to-remove.png"));
    await expect(page.getByText("e2e-to-remove.png")).toBeVisible({ timeout: 15_000 });

    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Entfernen" }).click();

    await expect(page.getByText("e2e-to-remove.png")).toHaveCount(0, { timeout: 15_000 });
    // A fresh upload control is available again for the same requirement.
    await expect(uploadInputFor(page, "Ausweisdokument")).toBeVisible();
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-keep.png"));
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-rejected.png"));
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-locked.png"));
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

    // Ausweisdokument allows up to 2 files.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-first.png"));
    await expect(page.getByText("e2e-first.png")).toBeVisible({ timeout: 15_000 });
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-second.png"));
    await expect(page.getByText("e2e-second.png")).toBeVisible({ timeout: 15_000 });

    await expect(uploadInputFor(page, "Ausweisdokument")).toHaveCount(0);
    // Replace remains available even at the limit.
    await expect(replaceInputFor(page, "Ausweisdokument").first()).toBeVisible();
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-superseded.png"));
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
    await uploadInputFor(page, "Ausweisdokument").setInputFiles(tinyPng("e2e-security.png"));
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
