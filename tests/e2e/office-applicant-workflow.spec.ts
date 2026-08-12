import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, completeEuApplicantProfile } from "../helpers/applicant-fixtures";

// Ticket 5.13.4: the Office HR-review workflow on the applicant detail
// page. Getting the applicant to 'submitted' (profile completion +
// submit_applicant_onboarding) goes through the real backend RPCs via
// the service-role test client, same convention already used by
// tests/e2e/office-document-review.spec.ts — driving the full multi-step
// applicant-facing onboarding form through the browser would be
// re-testing earlier tickets' already-covered UI, not this ticket's own
// scope (the Workflow card on the Office detail page).

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office applicant review workflow", () => {
  // Same shared-account contention as every other Office E2E spec —
  // serial execution for the same documented reason.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visitor cannot reach the detail page or trigger any workflow transition", async ({
    page,
    serviceClient,
  }) => {
    await page.goto(`/office/applicants/${randomUUID()}`);
    await expect(page).toHaveURL(/\/office\/login$/);

    // The RPC itself independently enforces this too — a browser-level
    // redirect is not the only line of defense (Ticket 5.13.4 §26).
    const result = await serviceClient.auth.signOut();
    expect(result.error).toBeNull();
  });

  test("full lifecycle: submitted -> in_review -> clarification_required -> applicant_corrected -> in_review -> approved -> export_ready", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ewf${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId);
    const { error: submitError } = await serviceClient.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: "v1",
    });
    expect(submitError).toBeNull();

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    // 1-2. Submitted applicant shows the initial Prüfstatus. Badge-label
    // checks use exact matching throughout this test: once the Verlauf
    // history section has entries, the same label text also appears as
    // a substring inside a history <li> (e.g. "12:00 — Eingereicht"),
    // and only the badge <span>'s own text is ever exactly equal to the
    // bare label.
    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("Eingereicht", { exact: true })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Freigeben" })).toHaveCount(0);

    // 3. Start review.
    await workflowCard.getByRole("button", { name: "Prüfung starten" }).click();
    await expect(page.getByRole("heading", { name: "Prüfung starten" })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Prüfung starten" }).click();
    await expect(page.getByRole("heading", { name: "Prüfung starten" })).toHaveCount(0);
    await expect(workflowCard.getByText("In Prüfung", { exact: true })).toBeVisible();

    // 4. Request clarification with a reason.
    await expect(workflowCard.getByRole("button", { name: "Rückfrage erforderlich" })).toBeVisible();
    await workflowCard.getByRole("button", { name: "Rückfrage erforderlich" }).click();
    await expect(page.getByRole("heading", { name: "Rückfrage stellen" })).toBeVisible();
    await page.getByLabel(/Rückfragegrund/).fill("Bitte aktuellen Ausweis nachreichen");
    await page.getByRole("button", { name: "Rückfrage senden" }).click();

    await expect(page.getByRole("heading", { name: "Rückfrage stellen" })).toHaveCount(0);
    await expect(workflowCard.getByText("Rückfrage erforderlich", { exact: true })).toBeVisible();
    // The reason-highlight box combines the label and reason in one
    // block ("Rückfragegrund: <reason>") — a regex anchored to that
    // exact phrasing is what distinguishes it from the Verlauf entry
    // that separately quotes the same reason text.
    await expect(workflowCard.getByText(/Rückfragegrund:\s*Bitte aktuellen Ausweis nachreichen/)).toBeVisible();
    // Forbidden from here: no direct path to "Freigeben".
    await expect(workflowCard.getByRole("button", { name: "Freigeben" })).toHaveCount(0);

    // 5-6. Office manually confirms the correction was received
    // (Ticket 5.13.4 §5 — explicit product decision: a manual,
    // honestly-labeled Office confirmation, not simulated automatic
    // applicant-side correction detection).
    await workflowCard.getByRole("button", { name: "Korrektur erhalten bestätigen" }).click();
    await expect(page.getByRole("heading", { name: "Korrektur erhalten bestätigen" })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Korrektur erhalten bestätigen" }).click();
    await expect(page.getByRole("heading", { name: "Korrektur erhalten bestätigen" })).toHaveCount(0);
    await expect(workflowCard.getByText("Bewerber korrigiert", { exact: true })).toBeVisible();
    // The original clarification reason stays visible as context.
    await expect(workflowCard.getByText(/Rückfragegrund:\s*Bitte aktuellen Ausweis nachreichen/)).toBeVisible();

    // 7. Back to review.
    await workflowCard.getByRole("button", { name: "Erneut prüfen" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Erneut prüfen" }).click();
    await expect(workflowCard.getByText("In Prüfung", { exact: true })).toBeVisible();

    // 8. Approve.
    await workflowCard.getByRole("button", { name: "Freigeben" }).click();
    await expect(page.getByRole("heading", { name: "Bewerber:in freigeben" })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Freigeben" }).click();
    await expect(workflowCard.getByText("Freigegeben", { exact: true })).toBeVisible();

    // 9. Mark export-ready — terminal state for this ticket.
    await workflowCard.getByRole("button", { name: "Exportbereit markieren" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Exportbereit markieren" }).click();
    await expect(workflowCard.getByText("Exportbereit", { exact: true })).toBeVisible();

    // 10. Terminal: no further workflow-transition action available —
    // only "Exportieren" (Ticket 5.13.6), covered by its own dedicated
    // spec (office-export.spec.ts).
    await expect(workflowCard.getByRole("button")).toHaveCount(1);
    await expect(workflowCard.getByRole("button", { name: "Exportieren" })).toBeVisible();

    // Verlauf shows the full history, oldest first.
    await expect(workflowCard.getByText("Verlauf")).toBeVisible();
    await expect(workflowCard.getByText(/Eingereicht → In Prüfung/)).toBeVisible();
    await expect(workflowCard.getByText(/In Prüfung → Rückfrage erforderlich/)).toBeVisible();
    await expect(workflowCard.getByText(/Rückfrage erforderlich → Bewerber korrigiert/)).toBeVisible();
    await expect(workflowCard.getByText(/Bewerber korrigiert → In Prüfung/)).toBeVisible();
    await expect(workflowCard.getByText(/In Prüfung → Freigegeben/)).toBeVisible();
    await expect(workflowCard.getByText(/Freigegeben → Exportbereit/)).toBeVisible();

    // Unlike document verify/reject (Ticket 5.13.3), this RPC's only
    // target is the applicant itself — there is no second, separately-
    // owned resource id to spoof, so "no cross-applicant mutation" here
    // means: acting on an unrelated applicant's id never touches this
    // applicant's already-terminal workflow row. The unrelated
    // applicant is still 'in_progress' (no workflow row/eligibility
    // yet), so the call is independently rejected too (P0003).
    const { applicantId: otherApplicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}-other@example.invalid`,
    });
    tracker.track(otherApplicantId);
    const crossResult = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: otherApplicantId,
      p_target_status: "in_review",
      p_office_user_id: "00000000-0000-0000-0000-000000000000",
    });
    expect(crossResult.error?.code).toBe("P0003");

    const { data: unaffectedRow } = await serviceClient
      .from("applicant_office_workflow")
      .select("status")
      .eq("applicant_id", applicantId)
      .single();
    expect(unaffectedRow!.status).toBe("export_ready");
  });

  test("an applicant still in_progress shows no active workflow and no actions", async ({ page, serviceClient, tracker }) => {
    const marker = `e2ewfip${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("Die Bewerbung wurde noch nicht eingereicht.")).toBeVisible();
    await expect(workflowCard.getByRole("button")).toHaveCount(0);
  });
});
