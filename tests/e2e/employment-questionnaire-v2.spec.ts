import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  berlinTodayForTest,
  completeEuApplicantProfile,
  saveValidAddress,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// T2 — Applicant Beschäftigung questionnaire (update_employment_v2):
// Hauptbeschäftigung/Werkstudent, Vorbeschäftigung über Personaldienstleister,
// year-bound Kurzfristige Beschäftigung, resume, and the applicant Review
// guidance for in-progress applicants with incomplete answers.

const SAVE = { name: "Speichern und weiter" };
const SUBMIT = { name: "Angaben verbindlich absenden" };

function agencySelect(page: Page) {
  return page.getByLabel(/Personaldienstleistungsunternehmen \(Zeitarbeit\) beschäftigt/);
}

function shortTermSelect(page: Page, year: number) {
  return page.getByLabel(new RegExp(`^Waren Sie im Jahr ${year} bereits kurzfristig beschäftigt\\?`));
}

function secondarySelect(page: Page) {
  return page.getByLabel(/Üben Sie aktuell eine Nebenbeschäftigung aus/);
}

async function seedToEmployment(
  serviceClient: Parameters<typeof saveValidPersonalData>[0],
  applicantId: string,
) {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
}

test.describe("Employment questionnaire v2 (T2)", () => {
  test("Hauptbeschäftigung with Vorbeschäftigung Ja and kurzfristige Beschäftigung Ja is saved via update_employment_v2 and restored on resume", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);
    const { iso: today, year } = berlinTodayForTest();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Hauptbeschäftigung" });
    await secondarySelect(page).selectOption({ label: "Nein" });
    await agencySelect(page).selectOption({ label: "Ja" });
    await shortTermSelect(page, year).selectOption({ label: "Ja" });

    // Required-field validation first.
    await page.getByRole("button", SAVE).click();
    await expect(page.getByText("Bitte geben Sie den Namen Ihres Arbeitgebers ein.")).toBeVisible();
    await expect(page.getByText("Bitte wählen Sie den Beschäftigungsumfang aus.")).toBeVisible();
    await expect(page.getByText("Bitte geben Sie den Kunden bzw. Einsatzbetrieb ein.")).toBeVisible();
    await expect(page.getByText("Bitte geben Sie die Anzahl der Tage ein.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));

    await page.getByLabel(/^Name des Arbeitgebers\s*\*?$/).fill("Beispiel GmbH");
    await page.getByLabel("Beschäftigungsumfang", { exact: false }).selectOption({ label: "Vollzeit" });
    await page.getByLabel("Name des Personaldienstleistungsunternehmens", { exact: false }).fill("Zeitarbeit AG");
    const from = (await dbPool.query("select ($1::date - 60)::text as d", [today])).rows[0].d as string;
    await page.getByLabel("Beschäftigt von", { exact: false }).fill(from);
    await page.getByLabel("Beschäftigt bis", { exact: false }).fill(today);
    await page.getByLabel("Kunde / Einsatzbetrieb", { exact: false }).fill("Kunde GmbH");
    await page.getByLabel(`Wie viele Tage waren Sie im Jahr ${year}`, { exact: false }).fill("15");
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    const { rows } = await dbPool.query(
      `select current_status::text, current_employer_name, current_employment_type::text,
              had_temp_agency_employment_18m, prior_agency_employer_name, prior_agency_from::text,
              prior_agency_to::text, prior_agency_client_name, had_short_term_employment_this_year,
              short_term_employment_days, short_term_employment_year
         from public.applicant_profiles where applicant_id = $1`,
      [applicant.applicantId],
    );
    expect(rows[0]).toEqual({
      current_status: "employed",
      current_employer_name: "Beispiel GmbH",
      current_employment_type: "full_time",
      had_temp_agency_employment_18m: true,
      prior_agency_employer_name: "Zeitarbeit AG",
      prior_agency_from: from,
      prior_agency_to: today,
      prior_agency_client_name: "Kunde GmbH",
      had_short_term_employment_this_year: true,
      short_term_employment_days: 15,
      short_term_employment_year: year,
    });

    // Resume: every answer is restored.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(page.getByLabel("Aktueller Status", { exact: false })).toHaveValue("employed");
    await expect(page.getByLabel(/^Name des Arbeitgebers\s*\*?$/)).toHaveValue("Beispiel GmbH");
    await expect(page.getByLabel("Beschäftigungsumfang", { exact: false })).toHaveValue("full_time");
    await expect(agencySelect(page)).toHaveValue("yes");
    await expect(page.getByLabel("Beschäftigt bis", { exact: false })).toHaveValue(today);
    await expect(shortTermSelect(page, year)).toHaveValue("yes");
    await expect(page.getByLabel(`Wie viele Tage waren Sie im Jahr ${year}`, { exact: false })).toHaveValue("15");

    // Nein clears the conditional details on the next save.
    await agencySelect(page).selectOption({ label: "Nein" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    const after = await dbPool.query(
      "select had_temp_agency_employment_18m, prior_agency_employer_name, prior_agency_to from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(after.rows[0]).toEqual({
      had_temp_agency_employment_18m: false,
      prior_agency_employer_name: null,
      prior_agency_to: null,
    });
  });

  test("Werkstudent needs only the employer, no Beschäftigungsumfang and no enrollment document", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);
    const { year } = berlinTodayForTest();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Werkstudent" });
    await expect(page.getByLabel("Beschäftigungsumfang", { exact: false })).toHaveCount(0);
    await expect(page.getByText(/Immatrikulationsbescheinigung|Schulbescheinigung/)).toHaveCount(0);

    await page.getByLabel(/^Name des Arbeitgebers\s*\*?$/).fill("Werk AG");
    await secondarySelect(page).selectOption({ label: "Nein" });
    await agencySelect(page).selectOption({ label: "Nein" });
    await shortTermSelect(page, year).selectOption({ label: "Nein" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    const { rows } = await dbPool.query(
      "select current_status::text, current_employer_name, current_employment_type from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(rows[0]).toEqual({
      current_status: "working_student",
      current_employer_name: "Werk AG",
      current_employment_type: null,
    });
    const requirements = await dbPool.query(
      "select document_type from public.applicant_document_requirements where applicant_id = $1 and document_type in ('school_certificate', 'university_enrollment_certificate')",
      [applicant.applicantId],
    );
    expect(requirements.rows).toEqual([]);
  });

  test("an in-progress applicant who completed Beschäftigung before T2 is sent back from Review, answers the new questions, and can then submit", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    // Pre-T2 applicant: every step saved, employment through the OLD RPC.
    await completeEuApplicantProfile(serviceClient, applicant.applicantId);
    const { year } = berlinTodayForTest();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toBeVisible();
    await expect(page.getByRole("button", SUBMIT)).toBeDisabled();

    await page.getByRole("link", { name: "Beschäftigungsangaben ergänzen" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));
    // Existing answers are kept; the new ones are empty.
    await expect(page.getByLabel("Aktueller Status", { exact: false })).toHaveValue("employed");
    await expect(page.getByLabel(/^Name des Arbeitgebers\s*\*?$/)).toHaveValue("");
    await expect(agencySelect(page)).toHaveValue("");
    await expect(shortTermSelect(page, year)).toHaveValue("");

    await page.getByLabel(/^Name des Arbeitgebers\s*\*?$/).fill("Beispiel GmbH");
    await page.getByLabel("Beschäftigungsumfang", { exact: false }).selectOption({ label: "Teilzeit" });
    await agencySelect(page).selectOption({ label: "Nein" });
    await shortTermSelect(page, year).selectOption({ label: "Nein" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByText("Teilzeit", { exact: true })).toBeVisible();
    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page.getByRole("button", SUBMIT).click();
    await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible();
  });

  test("a short-term answer from the previous calendar year (December -> January) must be answered again", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);
    const { year } = berlinTodayForTest();
    expectRpcSuccess(
      await saveValidEmploymentV2(serviceClient, applicant.applicantId, {
        hadShortTermEmploymentThisYear: true,
        shortTermEmploymentDays: 7,
      }),
    );
    // Simulate "answered last year" (the RPC itself only ever accepts the current year).
    await dbPool.query(
      "update public.applicant_profiles set short_term_employment_year = $2 where applicant_id = $1",
      [applicant.applicantId, year - 1],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText(`Kurzfristige Beschäftigung im Jahr ${year - 1}`, { exact: true })).toBeVisible();
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toBeVisible();

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(page.getByText(new RegExp(`Bitte beantworten Sie die Frage für das Jahr ${year} neu`))).toBeVisible();
    await expect(shortTermSelect(page, year)).toHaveValue("");
    await page.getByRole("button", SAVE).click();
    await expect(
      page.getByText(`Bitte geben Sie an, ob Sie im Jahr ${year} bereits kurzfristig beschäftigt waren.`),
    ).toBeVisible();

    await shortTermSelect(page, year).selectOption({ label: "Nein" });
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    const { rows } = await dbPool.query(
      "select had_short_term_employment_this_year, short_term_employment_days, short_term_employment_year from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(rows[0]).toEqual({
      had_short_term_employment_this_year: false,
      short_term_employment_days: null,
      short_term_employment_year: year,
    });
  });

  test("a historical submitted applicant without T2 answers is not flagged and Review renders without T2 noise", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    // Historical pre-T2 applicant exactly as the OLD submission RPC left
    // them (legacy employment, every T2 column NULL, status submitted).
    // The gated RPC (T6) can no longer create this state, so it is set up
    // directly; the status is the only thing the old RPC changed that
    // Review reads.
    await completeEuApplicantProfile(serviceClient, applicant.applicantId);
    await dbPool.query(
      "update public.applicants set status = 'submitted', submitted_at = now() where id = $1",
      [applicant.applicantId],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByRole("heading", { name: "Beschäftigungsangaben" })).toBeVisible();
    await expect(page.getByText("Hauptbeschäftigung", { exact: true })).toBeVisible();
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByText("Arbeitgeber", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Vorbeschäftigung über Personaldienstleister/)).toHaveCount(0);
    await expect(page.getByText(/Kurzfristige Beschäftigung im Jahr/)).toHaveCount(0);
    await expect(page.getByText("Gewünschte Wochenstunden")).toHaveCount(0);
    await expect(page.getByText("Haupt- oder Nebenbeschäftigung")).toHaveCount(0);
  });

  test("an in-progress applicant whose saved Vorbeschäftigung period drifted out of the 18-month window is blocked on Review and must update it", async ({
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
    const { iso: today } = berlinTodayForTest();
    expectRpcSuccess(
      await saveValidEmploymentV2(serviceClient, applicant.applicantId, {
        desiredStartDate: "2027-01-01",
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "ZA AG",
        priorAgencyFrom: today,
        priorAgencyTo: today,
        priorAgencyClientName: "Kunde GmbH",
      }),
    );
    // Simulate time passing: the saved period now ends before today's window start.
    const { rows: periodRows } = await dbPool.query(
      `update public.applicant_profiles
          set prior_agency_from = public.internal_prior_agency_window_start($2::date) - 40,
              prior_agency_to = public.internal_prior_agency_window_start($2::date) - 1
        where applicant_id = $1
        returning prior_agency_from::text as from_date, prior_agency_to::text as to_date`,
      [applicant.applicantId, today],
    );
    const drifted = periodRows[0] as { from_date: string; to_date: string };

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toBeVisible();
    await expect(page.getByRole("button", SUBMIT)).toBeDisabled();

    await page.getByRole("link", { name: "Beschäftigungsangaben ergänzen" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));
    await expect(agencySelect(page)).toHaveValue("yes");
    await expect(page.getByLabel("Beschäftigt bis", { exact: false })).toHaveValue(drifted.to_date);
    await expect(page.getByText(/hat sich seit Ihrer letzten Angabe verschoben/)).toBeVisible();

    await page.getByRole("button", SAVE).click();
    await expect(page.getByText(/Der angegebene Zeitraum liegt davor/)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));
    const unchanged = await dbPool.query(
      "select had_temp_agency_employment_18m, prior_agency_to::text as to_date from public.applicant_profiles where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(unchanged.rows[0]).toEqual({ had_temp_agency_employment_18m: true, to_date: drifted.to_date });

    await page.getByLabel("Beschäftigt bis", { exact: false }).fill(today);
    await page.getByRole("button", SAVE).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByRole("button", SUBMIT)).toBeEnabled();
  });

  test("a submitted applicant whose saved Vorbeschäftigung period later drifted is never blocked or flagged", async ({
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
    const { iso: today } = berlinTodayForTest();
    expectRpcSuccess(
      await saveValidEmploymentV2(serviceClient, applicant.applicantId, {
        desiredStartDate: "2027-01-01",
        hadTempAgencyEmployment18m: true,
        priorAgencyEmployerName: "ZA AG",
        priorAgencyFrom: today,
        priorAgencyTo: today,
        priorAgencyClientName: "Kunde GmbH",
      }),
    );
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicant.applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      }),
    );
    await dbPool.query(
      `update public.applicant_profiles
          set prior_agency_from = public.internal_prior_agency_window_start($2::date) - 40,
              prior_agency_to = public.internal_prior_agency_window_start($2::date) - 1
        where applicant_id = $1`,
      [applicant.applicantId, today],
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByRole("heading", { name: "Beschäftigungsangaben" })).toBeVisible();
    await expect(page.getByText("Personaldienstleister (Arbeitgeber)", { exact: true })).toBeVisible();
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Beschäftigungsangaben ergänzen" })).toHaveCount(0);
  });
  test("T6: a Review page that looked submittable is refused by the database when the stored answers went stale, and the applicant is guided back to Beschäftigung", async ({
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

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toHaveCount(0);
    await expect(page.getByRole("button", SUBMIT)).toBeEnabled();

    // While the page stays open the stored short-term answer goes stale
    // (modelled as an answer for the previous Berlin year — the New Year
    // case without depending on the wall clock). The page cannot know.
    await dbPool.query(
      "update public.applicant_profiles set short_term_employment_year = short_term_employment_year - 1 where applicant_id = $1",
      [applicant.applicantId],
    );

    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page.getByRole("button", SUBMIT).click();

    await expect(
      page.getByRole("alert").filter({ hasText: "Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur" }),
    ).toBeVisible();
    // Server-derived guidance is recomputed (router.refresh): the block appears.
    await expect(page.getByText("Bitte ergänzen bzw. aktualisieren:")).toBeVisible();
    await expect(page.getByRole("button", SUBMIT)).toBeDisabled();
    await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toHaveCount(0);

    const { rows } = await dbPool.query("select status from public.applicants where id = $1", [applicant.applicantId]);
    expect(rows[0].status).toBe("in_progress");

    await page.getByRole("alert").getByRole("link", { name: "Zur Beschäftigung" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));
  });
});
