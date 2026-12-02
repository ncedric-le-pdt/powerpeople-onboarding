import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  verifyRequiredDocumentsForTest,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { TestApplicantTracker } from "../helpers/test-data";

// B2 manual Belehrungen invitations, end to end in PREVIEW mode (set in
// playwright.config.ts): the whole Office workflow runs, but no email is
// sent, no usable link exists and nobody moves to Geschickt. Live sending
// is locked in source and in the database, so it cannot be exercised here.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function exportedApplicant(serviceClient: SupabaseClient, tracker: TestApplicantTracker) {
  const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
  const { applicantId } = await createSyntheticApplicant(serviceClient);
  tracker.track(applicantId);
  await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
  await verifyRequiredDocumentsForTest(serviceClient, applicantId, officeUserId, tracker, "Mannheim");
  expectRpcSuccess(
    await serviceClient.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: true,
      p_privacy_notice_version: "v1",
    }),
  );
  expectRpcSuccess(
    await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: applicantId,
      p_target_status: "export_ready",
      p_office_user_id: officeUserId,
      p_clarification_reason: null,
      p_office_branch: "Mannheim",
    }),
  );
  expectRpcSuccess(
    await serviceClient.rpc("zvoove_create_link", {
      p_applicant_id: applicantId,
      p_personalnummer: `e2e-inv-${applicantId.slice(0, 8)}`,
      p_resource_type: "candidate",
      p_zvoove_resource_id: "300000001",
      p_zvoove_office_id: 100,
    }),
  );
  const claimed = expectRpcSuccess(
    await serviceClient.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: "Mannheim",
      p_office_user_id: officeUserId,
    }),
  ) as Array<{ export_claim_token: string }>;
  expectRpcSuccess(
    await serviceClient.rpc("zvoove_export_finalize_attempt", {
      p_claim_token: claimed[0].export_claim_token,
      p_status: "success",
      p_error_code: null,
      p_attempted_fields: [],
      p_resolved_resource_type: "candidate",
      p_resolved_resource_id: "300000001",
    }),
  );
  return applicantId;
}

test.describe("Office Belehrungen invitations (preview mode)", () => {
  test.describe.configure({ mode: "serial" });

  let applicantId: string;

  test.beforeEach(async ({ serviceClient, tracker }) => {
    applicantId = await exportedApplicant(serviceClient, tracker);
  });

  test.afterEach(async ({ dbPool }) => {
    // Restrict-FKs: B2 rows go before the tracker deletes the applicant.
    await dbPool.query(`delete from public.belehrung_invitation_events where applicant_id = $1`, [applicantId]);
    await dbPool.query(`delete from public.belehrung_invitation_emails where applicant_id = $1`, [applicantId]);
    await dbPool.query(`delete from public.belehrung_cycles where applicant_id = $1`, [applicantId]);
  });

  async function openDetail(page: Page) {
    await loginOffice(page);
    await page.goto(`/office/belehrungen/${applicantId}`);
    await expect(page.getByTestId("employee-fields")).toBeVisible();
  }

  test("single invitation in preview mode: reviewed, confirmed once, nothing sent, status unchanged, history recorded", async ({ page, dbPool }) => {
    await openDetail(page);
    await expect(page.getByTestId("invitation-status")).toHaveText("Exportiert – noch nicht eingeladen");
    await expect(page.getByTestId("whatsapp-placeholder")).toHaveText("WhatsApp — Demnächst verfügbar");
    await expect(page.getByRole("status").filter({ hasText: "Testmodus" })).toBeVisible();

    await page.getByRole("button", { name: "Belehrung senden" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("eligible-count")).toHaveText("1");
    const confirm = dialog.getByRole("button", { name: /kein Versand/ });
    await confirm.dblclick();

    await expect(dialog.getByTestId("invitation-result")).toContainText("1 erfolgreich · 0 übersprungen · 0 fehlgeschlagen");
    await expect(dialog.getByText("Vorschau der E-Mail (nicht versendet)")).toBeVisible();
    await dialog.getByRole("button", { name: "Schließen" }).click();

    // Still Exportiert; the history shows the prepared invitation as a test-mode event, once.
    await expect(page.getByTestId("invitation-status")).toHaveText("Exportiert – noch nicht eingeladen");
    const history = page.getByTestId("invitation-history").getByRole("listitem");
    await expect(history).toHaveCount(1);
    await expect(history.first()).toContainText("Einladung vorbereitet");
    await expect(history.first()).toContainText("(Testmodus)");

    const rows = await dbPool.query(
      `select (select count(*) from public.belehrung_cycles where applicant_id = $1)::int as cycles,
              (select count(*) from public.belehrung_invitation_tokens)::int as tokens`,
      [applicantId],
    );
    expect(rows.rows[0]).toEqual({ cycles: 0, tokens: 0 });
  });

  // The Exportiert table (the only place with row selection) was removed from the overview; the component and its
  // component tests remain. The single-applicant invitation panel above is unchanged.
  test.skip("bulk review from the list: selected count, eligible recipient, missing e-mail identified, no double submission", async ({ page, dbPool }) => {
    const { rows } = await dbPool.query(
      `select p.first_name, p.last_name from public.applicant_profiles p where p.applicant_id = $1`,
      [applicantId],
    );
    const name = `${rows[0].first_name} ${rows[0].last_name}`;
    await loginOffice(page);
    await page.goto("/office/belehrungen");

    const send = page.getByRole("button", { name: "Belehrung senden" });
    await expect(send).toBeDisabled();
    await page.getByRole("checkbox", { name: `${name} auswählen` }).check();
    await expect(page.getByTestId("selection-summary")).toContainText("1 ausgewählt");
    await send.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("invitation-review")).toContainText("1 Mitarbeiter ausgewählt");
    await expect(dialog.getByTestId("eligible-count")).toHaveText("1");
    await expect(dialog.getByTestId("skipped-count")).toHaveText("0");
    await dialog.getByRole("button", { name: "Abbrechen" }).click();
    await expect(dialog).toBeHidden();

    // A missing e-mail address is identified and cannot be sent to.
    await dbPool.query(`update public.applicants set email = '   ' where id = $1`, [applicantId]);
    await page.reload();
    await page.getByRole("checkbox", { name: `${name} auswählen` }).check();
    await send.click();
    await expect(dialog.getByTestId("eligible-count")).toHaveText("0");
    await expect(dialog.getByTestId("skipped-count")).toHaveText("1");
    await expect(dialog.getByText("Keine E-Mail-Adresse")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /kein Versand/ })).toBeDisabled();
  });

  test("email correction: invitation e-mail shown apart from the original, who/when recorded, applicant e-mail untouched", async ({ page, dbPool }) => {
    const before = await dbPool.query(`select email from public.applicants where id = $1`, [applicantId]);
    await openDetail(page);
    const original = before.rows[0].email as string;
    await expect(page.getByTestId("invitation-email")).toHaveText(original.toLowerCase());

    await page.getByRole("button", { name: "E-Mail korrigieren" }).click();
    await page.getByLabel("Einladungs-E-Mail-Adresse").fill("not-an-email");
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByText("Bitte geben Sie eine gültige E-Mail-Adresse ein.")).toBeVisible();

    const corrected = `korrigiert-${applicantId.slice(0, 8)}@example.invalid`;
    await page.getByLabel("Einladungs-E-Mail-Adresse").fill(corrected);
    await page.getByRole("button", { name: "Speichern" }).click();
    await expect(page.getByText("Die Einladungs-E-Mail wurde korrigiert.")).toBeVisible();
    await expect(page.getByTestId("invitation-email")).toHaveText(corrected);
    await expect(page.getByTestId("original-email")).toContainText(original.toLowerCase());
    await expect(page.getByTestId("original-email")).toContainText("korrigiert von");
    await expect(page.getByTestId("invitation-history").getByRole("listitem").first()).toContainText("E-Mail-Adresse korrigiert");

    const after = await dbPool.query(`select email from public.applicants where id = $1`, [applicantId]);
    expect(after.rows[0].email).toBe(original);
  });

  test("layout: employee fields stack in ONE column on desktop and mobile; BELEHRUNGEN heading sits 189px below the last Office item", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openDetail(page);

    const gap = await page.evaluate(() => {
      const last = Array.from(document.querySelectorAll("aside nav a")).find((a) => a.textContent?.includes("Kommunikationsverlauf"))!;
      const heading = document.getElementById("sidebar-belehrungen-heading")!;
      return heading.getBoundingClientRect().top - last.getBoundingClientRect().bottom;
    });
    // The heading's own line box adds no offset (pt-0); allow sub-pixel rounding.
    expect(gap).toBeGreaterThanOrEqual(188);
    expect(gap).toBeLessThanOrEqual(190);

    for (const viewport of [{ width: 1280, height: 900 }, { width: 768, height: 900 }, { width: 375, height: 800 }]) {
      await page.setViewportSize(viewport);
      const boxes = await page.getByTestId("employee-fields").locator("> div").evaluateAll((rows) =>
        rows.map((row) => {
          const r = row.getBoundingClientRect();
          return { x: Math.round(r.x), y: r.y, bottom: r.bottom };
        }),
      );
      expect(boxes).toHaveLength(4);
      expect(new Set(boxes.map((b) => b.x)).size).toBe(1);
      for (let i = 1; i < boxes.length; i += 1) expect(boxes[i].y).toBeGreaterThanOrEqual(boxes[i - 1].bottom - 1);
    }
  });

  test("the invitation route needs no login, validates server-side and never exposes employee data", async ({ page }) => {
    // B3: the link opens an interstitial that performs no lookup (identical for every token);
    // only the employee's click exchanges the token, and an unusable token gets the neutral message.
    for (const token of ["definitely-not-a-valid-token", "VORSCHAU-NICHT-GUELTIG"]) {
      await page.goto(`/belehrungen/start/${token}`);
      await expect(page).not.toHaveURL(/\/login/);
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
      await page.getByRole("button", { name: "Belehrungen öffnen" }).click();
      await expect(page.getByText(/ungültig oder wurde ersetzt/)).toBeVisible();
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    }
  });
});
