import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { test, expect } from "../helpers/e2e/fixtures";
import { completeEuApplicantProfile, createSyntheticApplicant } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// Informationen anfordern: Office request -> applicant answers through the
// emailed link (no login) -> the answer shows up in the applicant detail and
// in Aktualisierung -> Office resolves it. RESEND_API_KEY is empty in this
// environment, so the email of a UI-created request fails (and is shown as
// such); the answer flow uses a request created through the production RPC
// with a token the test knows.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function submittedApplicant(serviceClient: SupabaseClient, marker: string): Promise<string> {
  const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
  await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
  await serviceClient.rpc("update_personal_data", {
    p_applicant_id: applicantId,
    p_first_name: `${marker}Anna`,
    p_last_name: "Rueckfrage",
    p_date_of_birth: "1990-05-15",
    p_place_of_birth: "Berlin",
    p_country_of_birth: "Deutschland",
    p_nationality: "Deutschland",
    p_salutation: "Herr",
    p_gender: "Weiblich",
    p_marital_status: "Ledig",
    p_branch: "Mannheim",
  });
  expectRpcSuccess(
    await serviceClient.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: true,
      p_privacy_notice_version: "test-v1",
    }),
  );
  return applicantId;
}

async function officeUserId(serviceClient: SupabaseClient): Promise<string> {
  const {
    data: { users },
  } = await serviceClient.auth.admin.listUsers();
  return users.find((u) => u.email === OFFICE_EMAIL)!.id;
}

test.describe("Informationen anfordern", () => {
  test.describe.configure({ mode: "serial" });

  test("Office creates a request from the detail page; a failed email is shown honestly and can be retried", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ereq${randomUUID().slice(0, 8)}`;
    const applicantId = await submittedApplicant(serviceClient, marker);
    tracker.track(applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const section = page.locator("section", { has: page.getByRole("heading", { name: "Informationsanfragen" }) });
    await expect(section.getByText("Es wurden noch keine Informationen angefordert.")).toBeVisible();

    await section.getByRole("button", { name: "Informationen anfordern" }).click();
    await expect(page.getByRole("heading", { name: "Informationen anfordern" })).toBeVisible();
    await page.getByLabel(/Nachricht an die Bewerber:in/).fill("Bitte senden Sie uns Ihre Steuer-ID.");
    await page.getByRole("button", { name: "Anfrage senden" }).click();
    await expect(page.getByRole("heading", { name: "Informationen anfordern" })).toHaveCount(0);

    // The email cannot be sent here: stored, never shown as sent.
    await expect(section.getByText("Wartet auf Antwort")).toBeVisible();
    await expect(section.getByText("E-Mail fehlgeschlagen")).toBeVisible();
    await expect(section.getByText("E-Mail versendet")).toHaveCount(0);
    await expect(section.getByText("Bitte senden Sie uns Ihre Steuer-ID.")).toBeVisible();
    await expect(section.getByText("Noch keine Antwort.")).toBeVisible();

    // The existing Prüfstatus follows (new -> In Nachreichung).
    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("In Nachreichung", { exact: true })).toBeVisible();

    await section.getByRole("button", { name: "E-Mail erneut senden" }).click();
    await expect(section.getByText(/2 Versandversuche/)).toBeVisible();

    // A second request keeps the first in the history.
    await section.getByRole("button", { name: "Informationen anfordern" }).click();
    await page.getByLabel(/Nachricht an die Bewerber:in/).fill("Und Ihre Telefonnummer bitte.");
    await page.getByRole("button", { name: "Anfrage senden" }).click();
    await expect(section.getByRole("listitem")).toHaveCount(2);
    await expect(section.getByText("Und Ihre Telefonnummer bitte.")).toBeVisible();
    await expect(section.getByText("Bitte senden Sie uns Ihre Steuer-ID.")).toBeVisible();
  });

  test("applicant answers through the link; Office sees it in Aktualisierung, opens it and resolves it", async ({
    page,
    browser,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2eans${randomUUID().slice(0, 8)}`;
    const applicantId = await submittedApplicant(serviceClient, marker);
    tracker.track(applicantId);
    const userId = await officeUserId(serviceClient);

    const rawToken = randomBytes(32).toString("base64url");
    const created = (
      expectRpcSuccess(
        await serviceClient.rpc("office_create_information_request", {
          p_applicant_id: applicantId,
          p_office_user_id: userId,
          p_office_branch: "Mannheim",
          p_message: "Bitte nennen Sie Ihre Steuer-ID.",
          p_request_key: randomUUID(),
          p_token_hash: createHash("sha256").update(rawToken).digest("hex"),
          p_expires_at: new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString(),
        }),
      ) as { request_id: string; delivery_id: string }[]
    )[0];
    expectRpcSuccess(
      await serviceClient.rpc("office_finalize_information_request_delivery", {
        p_delivery_id: created.delivery_id,
        p_office_user_id: userId,
        p_outcome: "sent",
        p_provider_message_id: "e2e",
        p_error_code: null,
      }),
    );

    // Applicant: a fresh, anonymous browser context on a phone-sized screen.
    const applicantContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const applicantPage = await applicantContext.newPage();
    try {
      await applicantPage.goto(`/rueckfrage/${rawToken}`);
      await expect(applicantPage.getByText("Bitte nennen Sie Ihre Steuer-ID.")).toBeVisible();
      const overflow = await applicantPage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(overflow).toBe(false);

      // Empty answers are refused.
      await applicantPage.getByRole("button", { name: "Antwort senden" }).click();
      await expect(applicantPage.locator("#information-request-answer-error")).toContainText("Bitte geben Sie eine Antwort ein.");

      await applicantPage.getByLabel(/Ihre Antwort/).fill("Meine Steuer-ID lautet 12345678903.");
      await applicantPage.getByRole("button", { name: "Antwort senden" }).click();
      await expect(applicantPage.getByRole("status")).toContainText("Ihre Antwort wurde übermittelt");

      // The link is single-use: reopening shows that it was answered, never the answer.
      await applicantPage.goto(`/rueckfrage/${rawToken}`);
      await expect(applicantPage.getByRole("heading", { name: "Antwort bereits übermittelt" })).toBeVisible();
      await expect(applicantPage.getByText("Meine Steuer-ID lautet")).toHaveCount(0);
      await expect(applicantPage.getByRole("textbox")).toHaveCount(0);

      // An unknown link reveals nothing.
      await applicantPage.goto(`/rueckfrage/${randomBytes(32).toString("base64url")}`);
      await expect(applicantPage.getByRole("heading", { name: "Link ungültig" })).toBeVisible();
      await applicantPage.goto("/rueckfrage/kaputt");
      await expect(applicantPage.getByRole("heading", { name: "Link ungültig" })).toBeVisible();
    } finally {
      await applicantContext.close();
    }

    // Office: the answer is an update in the existing Aktualisierung list.
    await loginOffice(page);
    await page.goto("/office/updates");
    const row = page.getByRole("main").getByRole("listitem").filter({ hasText: `${marker}Anna Rueckfrage` });
    await expect(row.getByText("Antwort auf Informationsanfrage")).toBeVisible();
    await expect(row.getByText("Beantwortet")).toBeVisible();

    // It opens the applicant at that request.
    await row.getByRole("link", { name: "Antwort auf Informationsanfrage" }).click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicantId}.*#informationsanfrage-${created.request_id}`));
    const entry = page.locator(`#informationsanfrage-${created.request_id}`);
    await expect(entry.getByText("Meine Steuer-ID lautet 12345678903.")).toBeVisible();
    await expect(entry.getByText("Beantwortet – Prüfung offen")).toBeVisible();
    // The answer did not resolve the request on its own.
    await expect(entry.getByRole("button", { name: "Als erledigt markieren" })).toBeVisible();

    await entry.getByRole("button", { name: "Als erledigt markieren" }).click();
    await entry.getByRole("button", { name: "Bestätigen" }).click();
    await expect(entry.getByText("Erledigt", { exact: true })).toBeVisible();
    await expect(entry.getByText("Meine Steuer-ID lautet 12345678903.")).toBeVisible();

    // Resolved: no longer an update.
    await page.goto("/office/updates");
    await expect(row.getByText("Antwort auf Informationsanfrage")).toHaveCount(0);
  });
});
