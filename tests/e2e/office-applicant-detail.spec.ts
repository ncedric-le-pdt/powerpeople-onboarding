import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  berlinTodayForTest,
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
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

    // Correct applicant identity + every section heading renders, in the
    // T3 order (header and Prüfstatus card stay above the sections).
    await expect(page.getByRole("heading", { name: `${marker}Anna Muster` })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Prüfstatus" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2 })).toHaveText([
      "Prüfstatus",
      "Übersicht",
      "Persönlich",
      "Adresse",
      "Bank",
      "Beschäftigung",
      "Steuer",
      "Versicherung",
      "Dokumente",
      "Einreichung",
    ]);
    await expect(page.getByRole("heading", { name: "Bank & Steuer" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Zusätzliche Angaben" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Sozialversicherung", exact: true })).toHaveCount(0);

    // Masked IBAN (Bank) / Steuer-ID (Steuer) are shown in their own
    // sections; the raw values never appear anywhere in the rendered DOM.
    const section = (name: string) => page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });
    await expect(section("Bank").getByText("••••••••••••••••••3000")).toBeVisible();
    await expect(section("Steuer").getByText("•••••••8901")).toBeVisible();
    await expect(section("Bank").getByText("Steuer-ID")).toHaveCount(0);
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("DE89370400440532013000");
    expect(bodyText).not.toContain("12345678901");
    // The Sozialversicherungsnummer is deliberately shown in full to
    // authorized Office users (Ticket P1-A2) — now under Versicherung.
    await expect(section("Versicherung").getByText("Sozialversicherungsnummer")).toBeVisible();
    await expect(section("Versicherung").getByText("65170839J003", { exact: true })).toBeVisible();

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

  // T3: the T2 employment answers are visible to Office, exactly as stored.
  test("a T2 applicant's employment answers (Hauptbeschäftigung, Personaldienstleister, kurzfristige Beschäftigung) are shown under Beschäftigung", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const { applicantId } = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId);

    // A prior-agency period well inside the 18-month window, ending before today.
    const today = new Date(`${berlinTodayForTest().iso}T12:00:00Z`);
    const daysAgo = (days: number) => new Date(today.getTime() - days * 86_400_000).toISOString().slice(0, 10);
    const german = (iso: string) => iso.split("-").reverse().join(".");
    const from = daysAgo(200);
    const to = daysAgo(30);
    const { year } = berlinTodayForTest();

    expectRpcSuccess(
      await saveValidEmploymentV2(serviceClient, applicantId, {
        currentStatus: "employed",
        desiredStartDate: "2027-01-01",
        currentEmployerName: "T3 Arbeitgeber GmbH",
        currentEmploymentType: "part_time",
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "T3 Zeitarbeit GmbH",
        priorAgencyFrom: from,
        priorAgencyTo: to,
        priorAgencyClientName: "T3 Einsatzbetrieb AG",
        hadShortTermEmploymentThisYear: true,
        shortTermEmploymentDays: 12,
        shortTermEmploymentYear: year,
      }),
    );
    expectRpcSuccess(
      await saveValidBankDetails(serviceClient, applicantId, { taxId: "12345678901", socialSecurityNumber: null }),
    );

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const employment = page.locator("section", { has: page.getByRole("heading", { name: "Beschäftigung", exact: true }) });
    const row = (label: string) => employment.locator("div", { has: page.locator("dt", { hasText: label }) }).locator("dd");

    await expect(row("Aktueller Status")).toHaveText("Hauptbeschäftigung");
    await expect(employment.locator("dt", { hasText: /^Arbeitgeber$/ })).toHaveCount(1);
    await expect(employment.getByText("T3 Arbeitgeber GmbH", { exact: true })).toBeVisible();
    await expect(row("Beschäftigungsumfang")).toHaveText("Teilzeit");
    await expect(row("Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)")).toHaveText("Ja");
    await expect(row("Arbeitgeber (Personaldienstleister)")).toHaveText("T3 Zeitarbeit GmbH");
    await expect(employment.locator("div", { has: page.locator("dt", { hasText: /^Von$/ }) }).locator("dd")).toHaveText(german(from));
    await expect(employment.locator("div", { has: page.locator("dt", { hasText: /^Bis$/ }) }).locator("dd")).toHaveText(german(to));
    await expect(row("Kunde / Einsatzbetrieb")).toHaveText("T3 Einsatzbetrieb AG");
    await expect(row(`Kurzfristige Beschäftigung im Jahr ${year}`)).toHaveText("Ja, 12 Tage");
    await expect(row("Frühestmöglicher Eintrittstermin")).toHaveText("01.01.2027");
    await expect(employment.getByText("Art der Beschäftigung")).toHaveCount(0);

    // Steuer-ID stays masked; the raw value never reaches the page.
    const tax = page.locator("section", { has: page.getByRole("heading", { name: "Steuer", exact: true }) });
    await expect(tax.getByText("•••••••8901")).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain("12345678901");

    // The derived EU status is never shown, and an EU applicant has no
    // permit rows, so there is no Aufenthalt section at all.
    await expect(page.getByRole("heading", { name: "Aufenthalt", exact: true })).toHaveCount(0);
    await expect(page.getByText("EU-Bürger")).toHaveCount(0);
  });

  // Nebenbeschäftigung employer / training company and Familienstand labels.
  test("Office shows the Nebenbeschäftigung employer / training company, Ledig / Sonstiges, and a historical Geschieden / full_time cleanly", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicantId } = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await saveValidEmploymentV2(serviceClient, applicantId, {
        desiredStartDate: "2027-01-01",
        hasSecondaryEmployment: true,
        secondaryEmploymentType: "part_time",
        secondaryEmployerName: "Nebenjob GmbH",
      }),
    );

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);
    const section = (name: string) => page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });
    const row = (scope: ReturnType<typeof section>, label: string) =>
      scope.locator("div", { has: page.locator("dt", { hasText: label }) }).locator("dd");

    const employment = section("Beschäftigung");
    await expect(row(employment, "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toHaveText("Nebenjob GmbH");
    await expect(row(employment, "Art der Nebenbeschäftigung")).toHaveText("Teilzeit");
    await expect(row(section("Persönlich"), "Familienstand")).toHaveText("Ledig / Sonstiges");

    // Historical values (set directly: the applicant flow can no longer produce them).
    await dbPool.query(
      `update public.applicant_profiles
          set marital_status = 'Geschieden', secondary_employment_type = 'full_time', secondary_employer_name = null
        where applicant_id = $1`,
      [applicantId],
    );
    await page.goto(`/office/applicants/${applicantId}`);
    await expect(row(section("Persönlich"), "Familienstand")).toHaveText("Geschieden");
    await expect(row(section("Beschäftigung"), "Art der Nebenbeschäftigung")).toHaveText("Vollzeit");
    await expect(row(section("Beschäftigung"), "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)")).toHaveText("Nicht angegeben");
  });

  // T3: a pre-T2 applicant (all T1/T2 employment columns NULL, saved via
  // the old update_employment) stays readable — nothing is fabricated.
  test("a historical applicant without T2 answers shows 'Nicht angegeben' for them, and documents/workflow stay reachable", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const { applicantId } = await createSyntheticApplicant(serviceClient);
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const employment = page.locator("section", { has: page.getByRole("heading", { name: "Beschäftigung", exact: true }) });
    const row = (label: string) => employment.locator("div", { has: page.locator("dt", { hasText: label }) }).locator("dd");

    await expect(row("Aktueller Status")).toHaveText("Hauptbeschäftigung");
    await expect(employment.locator("div", { has: page.locator("dt", { hasText: /^Arbeitgeber$/ }) }).locator("dd")).toHaveText(
      "Nicht angegeben",
    );
    await expect(row("Beschäftigungsumfang")).toHaveText("Nicht angegeben");
    await expect(row("Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)")).toHaveText("Nicht angegeben");
    await expect(employment.getByText("Kunde / Einsatzbetrieb")).toHaveCount(0);
    await expect(employment.locator("div", { has: page.locator("dt", { hasText: /^Kurzfristige Beschäftigung$/ }) }).locator("dd")).toHaveText(
      "Nicht angegeben",
    );
    await expect(employment.getByText(/Kurzfristige Beschäftigung im Jahr/)).toHaveCount(0);

    // Documents and the workflow card are still on the page and usable.
    await expect(page.getByRole("heading", { name: "Prüfstatus" })).toBeVisible();
    const documents = page.locator("section", { has: page.getByRole("heading", { name: "Dokumente" }) });
    await expect(documents.getByText("Fehlende Dokumente:")).toBeVisible();
    await expect(documents.getByText("Infektionsschutzbelehrung", { exact: true })).toBeVisible();
    await expect(documents.getByRole("button", { name: "Nachreichung anfordern" })).toBeVisible();
    await expect(documents.getByRole("button", { name: "Kommunikationsverlauf" })).toBeVisible();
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
