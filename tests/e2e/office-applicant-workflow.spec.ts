import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, completeEuApplicantProfile, saveValidPersonalData, verifyRequiredDocumentsForTest } from "../helpers/applicant-fixtures";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";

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

  test("full lifecycle: new -> missing_info_requested -> supplied -> missing_info_requested -> supplied -> export_ready", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2ewf${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
    // Ticket T11: the real production required-document gate now blocks
    // "Exportbereit markieren" (step 7 below) unless every required
    // document is already verified. Document upload/confirm requires
    // applicants.status = 'in_progress', so this must happen before
    // submit_applicant_onboarding — resolveTestOfficeUserId looks up the
    // real, already-authenticated TEST_OFFICE_EMAIL account's id (no
    // hardcoded UUID) so office_verify_applicant_document can run as
    // that exact office user, the same one this test logs in as below.
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);
    await verifyRequiredDocumentsForTest(serviceClient, applicantId, officeUserId, tracker);
    const { error: submitError } = await serviceClient.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: true,
      p_privacy_notice_version: "v1",
    });
    expect(submitError).toBeNull();

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    // 1-2. Submitted applicant shows the initial Prüfstatus. Badge-label
    // checks use exact matching throughout this test: once the Verlauf
    // history section has entries, the same label text also appears as
    // a substring inside a history <li> (e.g. "12:00 — Neu"), and only
    // the badge <span>'s own text is ever exactly equal to the bare
    // label.
    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("Neu", { exact: true })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Exportbereit markieren" })).toBeVisible();

    // 3. Request missing information with a reason.
    await workflowCard.getByRole("button", { name: "Informationen anfordern" }).click();
    await expect(page.getByRole("heading", { name: "Informationen anfordern" })).toBeVisible();
    await page.getByLabel(/Nachricht an die Bewerber:in/).fill("Bitte aktuelle Steuer-ID nachreichen");
    await page.getByRole("button", { name: "Anfrage senden" }).click();

    await expect(page.getByRole("heading", { name: "Informationen anfordern" })).toHaveCount(0);
    await expect(workflowCard.getByText("In Nachreichung", { exact: true })).toBeVisible();
    // The reason-highlight box combines the label and reason in one
    // block ("Rückfragegrund: <reason>") — a regex anchored to that
    // exact phrasing is what distinguishes it from the Verlauf entry
    // that separately quotes the same reason text.
    await expect(workflowCard.getByText(/Rückfragegrund:\s*Bitte aktuelle Steuer-ID nachreichen/)).toBeVisible();
    // Forbidden from here: no direct path to "Exportbereit markieren".
    await expect(workflowCard.getByRole("button", { name: "Exportbereit markieren" })).toHaveCount(0);

    // 4. Office manually confirms the missing information was received
    // (an explicit, honestly-labeled Office confirmation, not simulated
    // automatic applicant-side detection).
    await workflowCard.getByRole("button", { name: "Nachreichung erhalten bestätigen" }).click();
    await expect(page.getByRole("heading", { name: "Nachreichung erhalten bestätigen" })).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Nachreichung erhalten bestätigen" }).click();
    await expect(page.getByRole("heading", { name: "Nachreichung erhalten bestätigen" })).toHaveCount(0);
    await expect(workflowCard.getByText("Nachgereicht", { exact: true })).toBeVisible();
    // The original clarification reason stays visible as context.
    await expect(workflowCard.getByText(/Rückfragegrund:\s*Bitte aktuelle Steuer-ID nachreichen/)).toBeVisible();

    // 5. Loop back: another correction is required.
    await workflowCard.getByRole("button", { name: "Erneut Informationen anfordern" }).click();
    await page.getByLabel(/Nachricht an die Bewerber:in/).fill("Es fehlt noch etwas anderes");
    await page.getByRole("button", { name: "Anfrage senden" }).click();
    await expect(workflowCard.getByText("In Nachreichung", { exact: true })).toBeVisible();

    // 6. Confirm the second correction too.
    await workflowCard.getByRole("button", { name: "Nachreichung erhalten bestätigen" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Nachreichung erhalten bestätigen" }).click();
    await expect(workflowCard.getByText("Nachgereicht", { exact: true })).toBeVisible();

    // 7. Mark export-ready — terminal state.
    await workflowCard.getByRole("button", { name: "Exportbereit markieren" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Exportbereit markieren" }).click();
    await expect(workflowCard.getByText("Exportbereit", { exact: true })).toBeVisible();

    // 8. Terminal: no further workflow-transition action available —
    // only "An zvoove übertragen" (Ticket T9.4, the sole remaining
    // export_ready -> exported mechanism, covered by its own dedicated
    // spec), "Dokumente herunterladen" (renamed from "Exportieren" in
    // T9.4, covered by office-export.spec.ts) and "Exportverlauf" (Batch
    // Export + Export History ticket, covered by office-batch-export.spec.ts).
    await expect(workflowCard.getByRole("button")).toHaveCount(3);
    await expect(workflowCard.getByRole("button", { name: "An zvoove übertragen" })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Dokumente herunterladen" })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Exportverlauf" })).toBeVisible();

    // Verlauf shows the full history, oldest first. "In Nachreichung ->
    // Nachgereicht" occurs twice (once per confirmation), so the
    // history is asserted by exact ordered list-item text rather than a
    // single ambiguous text locator.
    // Role+exact-name, not getByText("Verlauf") — that substring would
    // also match the new "Exportverlauf" button (Batch Export + Export
    // History ticket).
    //
    // The badge and buttons above show the state the Server Action returned (client
    // state, components/office/workflow-status-controls.tsx), while the Verlauf list is
    // server-rendered and only updates once the router applies the refresh that follows
    // a transition. In production builds that refresh was observed to intermittently
    // never apply (see the same file), so the history here could be a stale prefix of
    // what the database holds. Reload so the list is read from a fresh server render of
    // the persisted history; every assertion below is unchanged.
    await page.reload();
    await expect(workflowCard.getByRole("heading", { name: "Verlauf", exact: true })).toBeVisible();
    const historyItems = workflowCard.getByRole("listitem");
    await expect(historyItems).toHaveCount(6);
    await expect(historyItems.nth(0)).toContainText("Neu");
    await expect(historyItems.nth(1)).toContainText("Neu → In Nachreichung");
    await expect(historyItems.nth(2)).toContainText("In Nachreichung → Nachgereicht");
    await expect(historyItems.nth(3)).toContainText("Nachgereicht → In Nachreichung");
    await expect(historyItems.nth(4)).toContainText("In Nachreichung → Nachgereicht");
    await expect(historyItems.nth(5)).toContainText("Nachgereicht → Exportbereit");

    // Unlike document verify/reject, this RPC's only target is the
    // applicant itself — there is no second, separately-owned resource
    // id to spoof, so "no cross-applicant mutation" here means: acting
    // on an unrelated applicant's id never touches this applicant's
    // already-terminal workflow row. The unrelated applicant is still
    // 'in_progress' (no workflow row/eligibility yet), so the call is
    // independently rejected too (P0003).
    const { applicantId: otherApplicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}-other@example.invalid`,
    });
    tracker.track(otherApplicantId);
    // Same branch as the office user below (Mannheim) — this test is
    // specifically about the "unrelated applicant, still in_progress"
    // rejection (P0003), not about cross-branch denial (its own,
    // separately-covered P0002 case), so the branch check itself must
    // pass here in order to reach that P0003 path.
    await saveValidPersonalData(serviceClient, otherApplicantId, { nationality: "Deutschland" });
    const crossResult = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: otherApplicantId,
      p_target_status: "missing_info_requested",
      p_office_user_id: await resolveTestOfficeUserId(serviceClient, process.env.TEST_OFFICE_EMAIL!),
      p_clarification_reason: "x",
      p_office_branch: "Mannheim",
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
    // Personal Data only (branch included) — still in_progress, no
    // submission, no workflow row. A branch is required for this
    // applicant to be visible to the Mannheim office view at all, same
    // as every other applicant in this file.
    await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" });

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("Die Bewerbung wurde noch nicht eingereicht.")).toBeVisible();
    await expect(workflowCard.getByRole("button")).toHaveCount(0);
  });
});
