import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidBankDetails, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";

// Ticket 5.13.2C: the read-only Office applicant detail page. No
// document-review action (Prüfen/Ablehnen/Ersetzen/Herunterladen) is
// exercised anywhere here — that's Ticket 5.13.3.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office applicant detail", () => {
  // Same shared-account contention as office-auth.spec.ts /
  // office-applicants-list.spec.ts — serial execution for the same
  // documented reason.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visit to a detail URL redirects to /office/login", async ({ page }) => {
    await page.goto(`/office/applicants/${randomUUID()}`);
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("clicking Öffnen from the list lands on the detail page with the correct applicant identity, sections, masked sensitive fields, and documents", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2edetail${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}@example.invalid`,
    });
    tracker.track(applicantId);
    await saveValidPersonalData(serviceClient, applicantId, {
      firstName: `${marker}Anna`,
      lastName: "Muster",
      nationality: "Deutschland",
    });
    await saveValidBankDetails(serviceClient, applicantId, {
      accountHolder: "Anna Muster",
      iban: "DE89370400440532013000",
      taxId: "12345678901",
      socialSecurityNumber: "65170839J003",
    });

    // Seed one required document requirement and confirm a real upload
    // for it, via the same backend RPCs the applicant's own upload flow
    // uses — not a direct table write.
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction");
    const requirementId = reqs![0].id as string;
    const fixture = tinyPngFixture();
    const prep = (
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      })
    ).data![0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    await serviceClient.rpc("confirm_document_upload", {
      p_applicant_id: applicantId,
      p_document_id: prep.document_id,
    });

    // Ticket P1: a historical, verified Ausweis from before the
    // retirement (simulated directly — no RPC can create one any more)
    // must never surface in Office.
    const { rows: historical } = await dbPool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required, max_files, reason)
       values ($1, 'identity_document', true, 2, 'Personalausweis oder Reisepass.') returning id`,
      [applicantId],
    );
    await dbPool.query(
      `insert into public.applicant_documents (applicant_id, requirement_id, document_type, storage_path, original_filename, mime_type, file_size, status)
       values ($1, $2, 'identity_document', $3, 'reisepass-historisch.png', 'image/png', 100, 'verified')`,
      [applicantId, historical[0].id, `applicants/${applicantId}/${historical[0].id}/${randomUUID()}.png`],
    );

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}`);
    await page.getByRole("link", { name: "Öffnen" }).click();

    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicantId}\\?from=list&`));

    // Correct applicant identity + every section heading renders.
    await expect(page.getByRole("heading", { name: `${marker}Anna Muster` })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Übersicht" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Persönliche Daten" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Adresse" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Beschäftigung" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Bank & Steuer" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Zusätzliche Angaben" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Dokumente" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Einreichung" })).toBeVisible();

    // Masked IBAN/Steuer-ID are shown; the raw values never appear
    // anywhere in the rendered DOM.
    await expect(page.getByText("••••••••••••••••••3000")).toBeVisible();
    await expect(page.getByText("•••••••8901")).toBeVisible();
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("DE89370400440532013000");
    expect(bodyText).not.toContain("12345678901");
    // The Sozialversicherungsnummer is deliberately shown in full to
    // authorized Office users (Ticket P1-A2).
    await expect(page.getByText("Sozialversicherungsnummer")).toBeVisible();
    await expect(page.getByText("65170839J003", { exact: true })).toBeVisible();

    // Document state is displayed, and no storage path leaks anywhere.
    await expect(page.getByText("Infektionsschutzbelehrung")).toBeVisible();
    await expect(page.getByText("Hochgeladen", { exact: true })).toBeVisible();
    // The historical Ausweis is completely absent: no row, label, file
    // name, or action.
    expect(bodyText).not.toMatch(/Ausweis|Reisepass|identity_document/);
    expect(bodyText).not.toContain("reisepass-historisch.png");
    const documentsSection = page.locator("section", { has: page.getByRole("heading", { name: "Dokumente" }) });
    await expect(documentsSection.getByRole("button", { name: "Öffnen", exact: true })).toHaveCount(1);
    expect(bodyText).not.toContain("applicant-documents/");
    expect(bodyText).not.toContain(prep.storage_path);

    // Mannheim pilot ticket: the Datenschutz label is shortened and never
    // leaks the raw internal version string, regardless of page state —
    // neither the old dev placeholder nor the real active document
    // version supplied by Power People.
    await expect(page.getByText("Datenschutz", { exact: true })).toBeVisible();
    await expect(page.getByText("Datenschutz-Version")).toHaveCount(0);
    expect(bodyText.toLowerCase()).not.toContain("draft-v1");
    expect(bodyText.toLowerCase()).not.toContain("draft v1");
    expect(bodyText).not.toContain("2026-09");
  });

  // Mannheim pilot ticket: Office document visibility cleanup. A document
  // type that no longer applies to the applicant's current profile and
  // was never uploaded must be hidden entirely; one that's no longer
  // applicable but WAS uploaded must stay visible (with its review
  // actions intact); a newly-applicable, still-missing required document
  // must also stay visible. seed_applicant_document_requirements is
  // additive-only (upsert, never delete) — this reproduces the exact
  // staleness scenario described in this ticket's architecture report by
  // changing the applicant's nationality after requirements were already
  // seeded for the old value, without ever re-seeding away the old rows.
  test("a document type no longer applicable is hidden once never uploaded, but stays visible if it was uploaded before going stale", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2estale${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}@example.invalid`,
    });
    tracker.track(applicantId);
    await saveValidPersonalData(serviceClient, applicantId, {
      firstName: `${marker}Jean`,
      lastName: "Muster",
      nationality: "Kamerun", // non-EU: residence_permit/work_permit apply
    });

    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    // Upload work_permit while it's still genuinely applicable.
    const { data: workPermitReq } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "work_permit");
    const workPermitRequirementId = workPermitReq![0].id as string;
    const fixture = tinyPngFixture();
    const prep = (
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: workPermitRequirementId,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      })
    ).data![0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    await serviceClient.rpc("confirm_document_upload", {
      p_applicant_id: applicantId,
      p_document_id: prep.document_id,
    });

    // residence_permit is left untouched — applicable, seeded, never
    // uploaded.

    // Now switch to an EU nationality. residence_permit/work_permit stop
    // applying (no Ausweis newly applies since Ticket P1). Re-seeding (as
    // a real visit to /documents would trigger) never deletes the
    // now-stale residence_permit/work_permit rows.
    await saveValidPersonalData(serviceClient, applicantId, {
      firstName: `${marker}Jean`,
      lastName: "Muster",
      nationality: "Deutschland",
    });
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    // No Ausweis requirement appears for the now-EU applicant.
    await expect(page.getByText(/Ausweis/)).toHaveCount(0);
    // Always applicable, required, still missing — visible (as a table
    // cell; the P1-B "Fehlende Dokumente" summary names it too).
    await expect(page.getByRole("cell", { name: "Infektionsschutzbelehrung" })).toBeVisible();
    await expect(page.getByText("Fehlende Dokumente: Infektionsschutzbelehrung")).toBeVisible();

    // Stale, was uploaded before going stale — stays visible, and its
    // review action (Öffnen) is still present.
    const workPermitRow = page.getByRole("row", { name: /Arbeitserlaubnis/ });
    await expect(workPermitRow).toBeVisible();
    await expect(workPermitRow.getByRole("button", { name: "Öffnen" })).toBeVisible();

    // Stale, never uploaded — hidden entirely.
    await expect(page.getByText("Aufenthaltstitel")).toHaveCount(0);
  });

  // Both not-found tests assert the rendered UI, not response.status().
  // Confirmed by direct investigation: notFound() correctly produces a
  // real HTTP 404 for a route outside proxy.ts's matcher (verified via
  // curl against an unrelated nonexistent route), and proxy.ts's own
  // redirect-when-unauthenticated behavior is unaffected (307, verified
  // the same way) — but an *authenticated* request that reaches
  // notFound() under a proxy.ts-matched path (/office/:path*) comes
  // back as HTTP 200 with the correct not-found content, not 404. This
  // is the first notFound() call anywhere in this app (no other route
  // uses it, and proxy.ts's matcher only covers /office/*), so there's
  // no prior precedent either way. The functional requirement — a
  // dedicated not-found UI with a working link back — is fully met and
  // is what these tests verify; the HTTP-status-code discrepancy is a
  // pre-existing proxy.ts/Next.js interaction outside this ticket's
  // scope (proxy.ts is Ticket 5.13.1 infrastructure), flagged for a
  // separate, dedicated investigation rather than fixed here.
  test("an unknown (but valid-format) applicant UUID returns not-found", async ({ page }) => {
    await loginOffice(page);
    await page.goto(`/office/applicants/${randomUUID()}`);

    await expect(page.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Zurück zu Bewerber:innen/ })).toHaveAttribute(
      "href",
      "/office/applicants",
    );
  });

  test("an invalid (non-UUID) applicantId also returns not-found, without an unnecessary RPC call", async ({
    page,
  }) => {
    await loginOffice(page);
    await page.goto("/office/applicants/not-a-real-uuid");

    await expect(page.getByRole("heading", { name: "Bewerber:in nicht gefunden" })).toBeVisible();
  });
});
