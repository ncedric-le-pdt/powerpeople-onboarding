import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../helpers/lohn-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import {
  callStaffUpdate,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  getEditState,
} from "../helpers/staff-edit-fixtures";
import { ZVOOVE_ALIGNMENT_REMINDER } from "../../lib/staff-edit/messages";

// Staff Bearbeiten + Änderungsverlauf, end to end: Office edits before the
// Zvoove export, is locked afterwards; Lohn edits after the export (in every
// Lohn state) and gets the manual-alignment reminder for Zvoove fields.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const LOHN_PASSWORD = "Lohn-E2E-Password-1!";
const lohnEmail = generateSyntheticLohnEmail();

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function loginLohn(page: Page): Promise<void> {
  await page.goto("/lohn/login");
  await page.getByLabel("E-Mail-Adresse").fill(lohnEmail);
  await page.getByLabel("Passwort").fill(LOHN_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/lohn$/, { timeout: 15_000 });
}

const section = (page: Page, name: string) =>
  page.locator("section", { has: page.getByRole("heading", { name, exact: true }) });

test.describe("Staff Bearbeiten", () => {
  test.describe.configure({ mode: "serial" });

  let lohnUserId: string;

  test.beforeAll(async ({ serviceClient }) => {
    lohnUserId = (
      await ensureTestLohnUser(serviceClient, { email: lohnEmail, password: LOHN_PASSWORD, fullName: "Lena Lohn" })
    ).userId;
  });

  test.afterAll(async ({ serviceClient }) => {
    await deleteTestLohnUser(serviceClient, lohnEmail);
  });

  // Per-document export evidence is durable; none of these applicants has documents.

  test.describe("Office, before the Zvoove export", () => {
    test("edits one section in place; one save is one event listing exactly the changed fields", async ({
      page,
      serviceClient,
      tracker,
    }) => {
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      const address = section(page, "Adresse");
      await expect(address.getByRole("button", { name: "Bearbeiten" })).toBeVisible();
      await expect(page.getByTestId("staff-edit-block-message")).toHaveCount(0);

      await address.getByRole("button", { name: "Bearbeiten" }).click();
      const form = page.getByRole("form", { name: "Adresse bearbeiten" });
      await expect(form).toBeVisible();
      // The form itself fits the viewport (phone and desktop alike).
      const formBox = await form.boundingBox();
      const viewportWidth = page.viewportSize()!.width;
      expect(formBox!.x).toBeGreaterThanOrEqual(0);
      expect(formBox!.x + formBox!.width).toBeLessThanOrEqual(viewportWidth);

      await form.getByLabel(/^Straße/).fill("Neue Straße");
      await form.getByLabel(/^Postleitzahl/).fill("10117");
      await form.getByRole("button", { name: "Speichern" }).click();

      await expect(page.getByRole("status").filter({ hasText: "Änderungen gespeichert." })).toBeVisible();
      await expect(page.getByRole("form", { name: "Adresse bearbeiten" })).toHaveCount(0);
      await expect(section(page, "Adresse").getByText("Neue Straße", { exact: true })).toBeVisible();
      await expect(section(page, "Adresse").getByText("10117", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: "Änderungsverlauf" }).click();
      const events = page.getByRole("list", { name: "Änderungen" }).getByRole("listitem");
      await expect(events).toHaveCount(1);
      await expect(events.first()).toContainText("Office");
      await expect(events.first()).toContainText("Straße");
      await expect(events.first()).toContainText("Musterstraße");
      await expect(events.first()).toContainText("Neue Straße");
      await expect(events.first()).toContainText("Postleitzahl");
      await expect(events.first()).toContainText("10115");
      await expect(events.first()).toContainText("10117");
      // Ort did not change: it is not part of the event.
      await expect(events.first().locator("dt", { hasText: /^Stadt$/ })).toHaveCount(0);
      // German labels only.
      expect(await events.first().innerText()).not.toMatch(/postal_code|street/);
    });

    test("a save without any change creates no event", async ({ page, serviceClient, tracker }) => {
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await section(page, "Adresse").getByRole("button", { name: "Bearbeiten" }).click();
      await page.getByRole("form", { name: "Adresse bearbeiten" }).getByRole("button", { name: "Speichern" }).click();
      await expect(page.getByRole("status").filter({ hasText: "keine Änderungen" })).toBeVisible();

      await page.getByRole("button", { name: "Änderungsverlauf" }).click();
      await expect(page.getByText("Keine Änderungen erfasst.")).toBeVisible();
    });

    test("validation errors are shown on the field and nothing is saved", async ({ page, serviceClient, dbPool, tracker }) => {
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await section(page, "Adresse").getByRole("button", { name: "Bearbeiten" }).click();
      const form = page.getByRole("form", { name: "Adresse bearbeiten" });
      await form.getByLabel(/^Telefonnummer/).fill("abc");
      await form.getByRole("button", { name: "Speichern" }).click();

      await expect(form.getByText("Bitte geben Sie eine gültige Telefonnummer ein.")).toBeVisible();
      await expect(form).toBeVisible();
      expect((await currentSectionValues(dbPool, applicantId, "address")).contact_phone).toBe("+49 151 23456789");
      const count = await dbPool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [applicantId]);
      expect(count.rows[0].n).toBe(0);
    });

    test("IBAN and Steuer-ID are shown in full and editable; the history keeps only masked values, the SSN only 'geändert'", async ({
      page,
      serviceClient,
      dbPool,
      tracker,
    }) => {
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await dbPool.query("update public.applicant_profiles set tax_id = '86095742719' where applicant_id = $1", [applicantId]);
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await expect(section(page, "Bank").getByText("DE89 3704 0044 0532 0130 00")).toBeVisible();
      await expect(section(page, "Steuer").getByText("86095742719", { exact: true })).toBeVisible();

      // Bank: the form is pre-filled with the current full IBAN.
      await section(page, "Bank").getByRole("button", { name: "Bearbeiten" }).click();
      const bank = page.getByRole("form", { name: "Bank bearbeiten" });
      await expect(bank.getByLabel(/^IBAN/)).toHaveValue("DE89370400440532013000");
      await bank.getByLabel(/^IBAN/).fill("DE02 1203 0000 0000 2020 51");
      await bank.getByRole("button", { name: "Speichern" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Änderungen gespeichert." })).toBeVisible();
      await expect(section(page, "Bank").getByText("DE02 1203 0000 0000 2020 51")).toBeVisible();

      await section(page, "Steuer").getByRole("button", { name: "Bearbeiten" }).click();
      const tax = page.getByRole("form", { name: "Steuer bearbeiten" });
      await expect(tax.getByLabel("Steuer-ID", { exact: true })).toHaveValue("86095742719");
      await tax.getByLabel("Steuer-ID", { exact: true }).fill("47036892816");
      await tax.getByRole("button", { name: "Speichern" }).click();
      await expect(section(page, "Steuer").getByText("47036892816", { exact: true })).toBeVisible();

      await section(page, "Versicherung").getByRole("button", { name: "Bearbeiten" }).click();
      const insurance = page.getByRole("form", { name: "Versicherung bearbeiten" });
      await insurance.getByLabel(/Sozialversicherungsnummer/).fill("15070649C103");
      await insurance.getByRole("button", { name: "Speichern" }).click();
      await expect(section(page, "Versicherung").getByText("15070649C103", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: "Änderungsverlauf" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("listitem")).toHaveCount(3);
      const text = await dialog.innerText();
      expect(text).toContain("•••• 3000");
      expect(text).toContain("•••• 2051");
      expect(text).toContain("•••• 2719");
      expect(text).toContain("•••• 2816");
      expect(text).toContain("Sozialversicherungsnummer geändert");
      for (const secret of ["DE89370400440532013000", "DE02120300000000202051", "86095742719", "47036892816", "15070649C103"]) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain(secret.replace(/(.{4})/g, "$1 ").trim());
      }
    });

    test("a stale form is refused with a conflict and can be reloaded", async ({ page, serviceClient, dbPool, tracker }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await section(page, "Adresse").getByRole("button", { name: "Bearbeiten" }).click();
      const form = page.getByRole("form", { name: "Adresse bearbeiten" });
      await expect(form).toBeVisible();

      // A colleague saves the same section while this form is open.
      const state = await getEditState(serviceClient, officeUserId, "office", applicantId);
      const values = { ...(await currentSectionValues(dbPool, applicantId, "address")), city: "Kollegenstadt" };
      const result = await callStaffUpdate(serviceClient, {
        actorUserId: officeUserId, role: "office", applicantId, section: "address", values, version: state.version,
      });
      expectRpcSuccess(result);

      await form.getByLabel(/^Straße/).fill("Meine Straße");
      await form.getByRole("button", { name: "Speichern" }).click();

      await expect(form.getByRole("alert")).toContainText("zwischenzeitlich geändert");
      expect((await currentSectionValues(dbPool, applicantId, "address")).street).toBe("Musterstraße");

      await form.getByRole("button", { name: "Neu laden" }).click();
      await expect(page.getByRole("form", { name: "Adresse bearbeiten" }).getByLabel(/^Stadt/)).toHaveValue("Kollegenstadt");
    });

    test("an in-progress applicant cannot be edited", async ({ page, serviceClient, tracker }) => {
      const { applicantId } = await createSyntheticApplicant(serviceClient);
      tracker.track(applicantId);
      expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId));
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await expect(page.getByTestId("staff-edit-block-message")).toContainText("erst möglich");
      await expect(page.getByRole("button", { name: "Bearbeiten" })).toHaveCount(0);
    });
  });

  test.describe("Office, after the Zvoove export", () => {
    test("is read-only with a clear explanation; a form opened before the export is refused on save", async ({
      page,
      serviceClient,
      dbPool,
      tracker,
    }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await section(page, "Adresse").getByRole("button", { name: "Bearbeiten" }).click();
      const form = page.getByRole("form", { name: "Adresse bearbeiten" });
      await form.getByLabel(/^Straße/).fill("Zu spät");

      await exportApplicant(serviceClient, applicantId, officeUserId);

      await form.getByRole("button", { name: "Speichern" }).click();
      await expect(form.getByRole("alert")).toContainText("Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen.");
      expect((await currentSectionValues(dbPool, applicantId, "address")).street).toBe("Musterstraße");

      await page.goto(`/office/applicants/${applicantId}`);
      await expect(page.getByTestId("staff-edit-block-message")).toHaveText(
        "Bearbeitung nicht mehr möglich – bereits an Zvoove übertragen.",
      );
      await expect(page.getByRole("button", { name: "Bearbeiten" })).toHaveCount(0);
      // The history stays readable.
      await expect(page.getByRole("button", { name: "Änderungsverlauf" })).toBeVisible();
    });

    test("while the export is running Office sees the temporary message", async ({ page, serviceClient, tracker }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      expectRpcSuccess(
        await serviceClient.rpc("office_transition_applicant_workflow", {
          p_applicant_id: applicantId, p_target_status: "export_ready", p_office_user_id: officeUserId, p_office_branch: "Mannheim",
        }),
      );
      expectRpcSuccess(
        await serviceClient.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: applicantId, p_office_branch: "Mannheim", p_office_user_id: officeUserId, p_scope: "full",
        }),
      );
      await loginOffice(page);
      await page.goto(`/office/applicants/${applicantId}`);

      await expect(page.getByTestId("staff-edit-block-message")).toHaveText(
        "Bearbeitung derzeit nicht möglich – Übertragung zu Zvoove läuft.",
      );
      await expect(page.getByRole("button", { name: "Bearbeiten" })).toHaveCount(0);
    });
  });

  test.describe("Lohn, after the Zvoove export", () => {
    test("a pre-export applicant is not part of the Lohn population", async ({ page, serviceClient, tracker }) => {
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await loginLohn(page);
      const response = await page.goto(`/lohn/applicants/${applicantId}`);
      expect(response?.status()).toBe(404);
      await expect(page.getByRole("button", { name: "Bearbeiten" })).toHaveCount(0);
    });

    test("edits a Zvoove field (reminder shown) and a non-Zvoove field (no reminder); Office and Lohn share one history", async ({
      page,
      serviceClient,
      tracker,
    }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      // an Office correction before the export ...
      const state = await getEditState(serviceClient, officeUserId, "office", applicantId);
      expectRpcSuccess(
        await callStaffUpdate(serviceClient, {
          actorUserId: officeUserId, role: "office", applicantId, section: "address",
          values: { street: "Bahnhofstraße 14", house_number: "12a", address_addition: null, postal_code: "10115", city: "Berlin", country: "Deutschland", contact_phone: "+49 151 23456789" },
          version: state.version,
        }),
      );
      await exportApplicant(serviceClient, applicantId, officeUserId);

      await loginLohn(page);
      await page.goto(`/lohn/applicants/${applicantId}`);
      await expect(page.getByTestId("staff-edit-block-message")).toHaveCount(0);

      // ... Zvoove-relevant Lohn correction: bank
      const bank = page.locator('section[aria-labelledby="crosscheck-bank"]');
      await bank.getByRole("button", { name: "Bearbeiten" }).click();
      const bankForm = page.getByRole("form", { name: "Bank bearbeiten" });
      await bankForm.getByLabel(/^IBAN/).fill("DE02120300000000202051");
      await bankForm.getByRole("button", { name: "Speichern" }).click();
      await expect(page.getByRole("status").filter({ hasText: ZVOOVE_ALIGNMENT_REMINDER })).toBeVisible();

      // ... non-Zvoove correction: employment (no reminder)
      const employment = page.locator('section[aria-labelledby="lohn-profile-employment"]');
      await employment.getByRole("button", { name: "Bearbeiten" }).click();
      const employmentForm = page.getByRole("form", { name: "Beschäftigung bearbeiten" });
      await employmentForm.getByLabel(/^Arbeitgeber \*$/).fill("Korrigierte GmbH");
      await employmentForm.getByRole("button", { name: "Speichern" }).click();
      const employmentWrapper = page.locator('[data-staff-section="employment"]');
      await expect(employmentWrapper.getByRole("status")).toHaveText("Änderungen gespeichert.");
      await expect(employmentWrapper).not.toContainText(ZVOOVE_ALIGNMENT_REMINDER);
      // the reminder was a one-time hint for the Zvoove-relevant save, not a lasting state
      await expect(page.getByText(ZVOOVE_ALIGNMENT_REMINDER)).toHaveCount(0);

      await page.getByRole("button", { name: "Änderungsverlauf" }).click();
      const events = page.getByRole("list", { name: "Änderungen" }).getByRole("listitem");
      await expect(events).toHaveCount(3);
      await expect(events.nth(0)).toContainText("Lena Lohn · Lohn");
      await expect(events.nth(0)).toContainText("Arbeitgeber");
      await expect(events.nth(1)).toContainText("Lena Lohn · Lohn");
      await expect(events.nth(1)).toContainText("IBAN");
      await expect(events.nth(1)).toContainText("•••• 3000");
      await expect(events.nth(1)).toContainText("•••• 2051");
      await expect(events.nth(2)).toContainText("· Office");
      await expect(events.nth(2)).toContainText("Bahnhofstraße 14");
    });

    test("Bearbeiten stays available after Erledigt; an edit after it shows 'Nach Erledigt geändert' without reopening the review", async ({
      page,
      serviceClient,
      dbPool,
      tracker,
    }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await exportApplicant(serviceClient, applicantId, officeUserId);
      expectRpcSuccess(
        await serviceClient.rpc("lohn_complete_applicant_review", { p_lohn_user_id: lohnUserId, p_applicant_id: applicantId }),
      );

      await loginLohn(page);
      await page.goto(`/lohn/applicants/${applicantId}`);
      await expect(page.getByText("Erledigt", { exact: true }).first()).toBeVisible();
      await expect(page.getByTestId("changed-after-completion")).toHaveCount(0);

      const personal = page.locator('section[aria-labelledby="crosscheck-person"]');
      await personal.getByRole("button", { name: "Bearbeiten" }).click();
      const form = page.getByRole("form", { name: "Persönliche Daten bearbeiten" });
      await form.getByLabel(/^Nachname/).fill("NachErledigt");
      await form.getByRole("button", { name: "Speichern" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Änderungen gespeichert." })).toBeVisible();

      await expect(page.getByTestId("changed-after-completion")).toHaveText("Nach Erledigt geändert");
      // still Erledigt, still exactly one completion
      await expect(page.getByText("Erledigt", { exact: true }).first()).toBeVisible();
      const completions = await dbPool.query("select count(*)::int as n from public.lohn_review_completions where applicant_id = $1", [applicantId]);
      expect(completions.rows[0].n).toBe(1);
    });

    test("the Lohn cross-check and profile cards show the full IBAN and Steuer-ID", async ({ page, serviceClient, dbPool, tracker }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await dbPool.query("update public.applicant_profiles set tax_id = '86095742719' where applicant_id = $1", [applicantId]);
      await exportApplicant(serviceClient, applicantId, officeUserId);

      await loginLohn(page);
      await page.goto(`/lohn/applicants/${applicantId}`);

      await expect(page.getByText("DE89 3704 0044 0532 0130 00").first()).toBeVisible();
      await expect(page.getByText("86095742719", { exact: true })).toBeVisible();
    });

    test("the Lohn edit form is usable on a narrow screen without horizontal scrolling", async ({ page, serviceClient, tracker }) => {
      const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
      const applicantId = await createSubmittedApplicant(serviceClient, tracker);
      await exportApplicant(serviceClient, applicantId, officeUserId);
      await page.setViewportSize({ width: 375, height: 812 });

      await loginLohn(page);
      await page.goto(`/lohn/applicants/${applicantId}`);
      const employment = page.locator('section[aria-labelledby="lohn-profile-employment"]');
      await employment.getByRole("button", { name: "Bearbeiten" }).click();
      const form = page.getByRole("form", { name: "Beschäftigung bearbeiten" });
      await expect(form).toBeVisible();
      // The Bearbeiten form and the history dialog stay inside the viewport. (The page
      // itself can overflow because of the existing Lohn cross-check tables; that is
      // unrelated to this feature and not asserted here.)
      expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.getByRole("button", { name: "Abbrechen" }).click();
      await page.getByRole("button", { name: "Änderungsverlauf" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByText("Keine Änderungen erfasst.")).toBeVisible();
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    });
  });

  test("an unauthenticated visitor is sent to the login, never shown an applicant", async ({ page }) => {
    await page.goto(`/office/applicants/${randomUUID()}`);
    await expect(page).toHaveURL(/\/office\/login$/);
    await page.goto(`/lohn/applicants/${randomUUID()}`);
    await expect(page).toHaveURL(/\/lohn\/login$/);
  });
});

test.describe("Staff Bearbeiten — Steuer-ID follow-up answer", () => {
  const QUESTION = "Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet";

  test("Office sees the stored answer, a historical NULL reads 'Nicht angegeben' (not Nein), and can correct it without it being forced", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicantId = await createSubmittedApplicant(serviceClient, tracker);
    const answerRow = () => section(page, "Steuer").getByText(QUESTION, { exact: true }).locator("..");
    await loginOffice(page);

    // Answered Nein at submission.
    await page.goto(`/office/applicants/${applicantId}`);
    await expect(answerRow()).toContainText("Nein");

    // A historical applicant (submitted before the question existed): unanswered, never Nein.
    await dbPool.query(
      "update public.applicant_profiles set tax_id_provided_to_other_employer = null where applicant_id = $1",
      [applicantId],
    );
    await page.goto(`/office/applicants/${applicantId}`);
    await expect(answerRow()).toContainText("Nicht angegeben");
    await expect(answerRow()).not.toContainText("Nein");

    // Correcting only the Steuer-ID keeps the answer unanswered.
    await section(page, "Steuer").getByRole("button", { name: "Bearbeiten" }).click();
    const tax = page.getByRole("form", { name: "Steuer bearbeiten" });
    await expect(tax.getByLabel(QUESTION)).toHaveValue("");
    await tax.getByLabel("Steuer-ID", { exact: true }).fill("47036892816");
    await tax.getByRole("button", { name: "Speichern" }).click();
    await expect(section(page, "Steuer").getByText("47036892816", { exact: true })).toBeVisible();
    await expect(answerRow()).toContainText("Nicht angegeben");

    // Setting the answer works and is shown.
    await section(page, "Steuer").getByRole("button", { name: "Bearbeiten" }).click();
    await page.getByRole("form", { name: "Steuer bearbeiten" }).getByLabel(QUESTION).selectOption({ label: "Ja" });
    await page.getByRole("form", { name: "Steuer bearbeiten" }).getByRole("button", { name: "Speichern" }).click();
    await expect(answerRow()).toContainText("Ja");

    const stored = await dbPool.query(
      "select tax_id_provided_to_other_employer as a from public.applicant_profiles where applicant_id = $1",
      [applicantId],
    );
    expect(stored.rows[0].a).toBe(true);
  });
});
