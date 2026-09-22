import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import JSZip from "jszip";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, completeEuApplicantProfile } from "../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";
import { expectRpcSuccess } from "../helpers/rpc";
import { setApplicantWorkflowExportedForTest } from "../helpers/database";
import { resolveTestOfficeUserId } from "../helpers/office-fixtures";

// Ticket 5.13.6: Office Export v1. Getting the applicant to export_ready
// goes through the real backend RPCs via the service-role test client —
// same convention as office-applicant-workflow.spec.ts, whose own full
// lifecycle test already exercises the Office UI path to export_ready;
// this spec starts directly from that state so it can focus on the
// export button/download/history behavior itself.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office Export v1", () => {
  // Same shared-account contention as every other Office E2E spec —
  // serial execution for the same documented reason.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visitor is redirected away from the export route before it ever runs", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2oexp-noauth${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);

    // Same pattern as office-applicant-workflow.spec.ts's own
    // unauthenticated test: proxy.ts's optimistic check (matcher
    // "/office/:path*") redirects any unauthenticated request under
    // /office/*, including this export route, before it ever reaches
    // the Route Handler's own authoritative verifyOfficeSession() check
    // — a browser-level redirect is not the only line of defense, but
    // it's the layer this E2E-level test observes; the Route Handler's
    // own 401 branch is exercised by every authenticated test below it
    // never being reached without a real session.
    await page.goto(`/office/applicants/${applicantId}/export`);
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  /**
   * Drives an EU applicant all the way to export_ready with one
   * uploaded, VERIFIED document (identity_document, kept as the
   * filename this spec asserts on), via real RPCs.
   *
   * Ticket T11: office_transition_applicant_workflow now blocks
   * export_ready unless EVERY is_required=true document is current +
   * verified — an EU applicant has two (identity_document AND
   * infection_protection_instruction), and the original version of this
   * helper only ever uploaded the first, never verified either one.
   * Document upload/confirm requires applicants.status = 'in_progress',
   * so all of this runs before submit_applicant_onboarding.
   */
  async function exportReadyApplicantWithDocument(
    serviceClient: Parameters<typeof createSyntheticApplicant>[0],
    marker: string,
  ): Promise<{ applicantId: string; firstName: string; lastName: string }> {
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    await completeEuApplicantProfile(serviceClient, applicantId);
    const officeUserId = await resolveTestOfficeUserId(serviceClient, OFFICE_EMAIL);

    const fixture = tinyPngFixture();
    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "identity_document");
    const requirementId = reqs![0].id as string;
    const prep = expectRpcSuccess(
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirementId,
        p_original_filename: "e2e-export-identity.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, prep.storage_path);
    expectRpcSuccess(
      await serviceClient.rpc("confirm_document_upload", {
        p_applicant_id: applicantId,
        p_document_id: prep.document_id,
      }),
    );
    expectRpcSuccess(
      await serviceClient.rpc("office_verify_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: prep.document_id,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );

    // The applicant's other required document (infection_protection_instruction)
    // has no assertion of its own in this spec — a plain upload+confirm+verify
    // is enough to satisfy the gate.
    const { data: otherReqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction");
    const otherPrep = expectRpcSuccess(
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: otherReqs![0].id,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, otherPrep.storage_path);
    expectRpcSuccess(
      await serviceClient.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: otherPrep.document_id }),
    );
    expectRpcSuccess(
      await serviceClient.rpc("office_verify_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: otherPrep.document_id,
        p_office_user_id: officeUserId,
        p_office_branch: "Mannheim",
      }),
    );

    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );

    // completeEuApplicantProfile's own default personal data (see
    // applicant-fixtures.ts's DEFAULT_EU_PERSONAL_DATA) — asserted here
    // rather than hardcoded independently, so this test breaks loudly if
    // that default ever changes instead of silently asserting the wrong name.
    return { applicantId, firstName: "Anaïs", lastName: "Testperson" };
  }

  // UX refinement ticket, Change 8: the ZIP contains only Dokumente/ —
  // no Personalfragebogen PDF at the root any more.
  //
  // Ticket T9.4: this button was renamed "Exportieren" -> "Dokumente
  // herunterladen" and is no longer a one-way workflow action — it is a
  // purely local documents/download utility that never touches
  // applicant_office_workflow. Only a confirmed structured Zvoove export
  // (An zvoove übertragen, covered by its own dedicated spec) can ever
  // move the applicant to Exportiert now.
  test("Dokumente herunterladen downloads a ZIP containing only Dokumente/, records export history, and never changes workflow status", async ({
    page,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const marker = `e2oexp${randomUUID().slice(0, 8)}`;
    const { applicantId, firstName, lastName } = await exportReadyApplicantWithDocument(serviceClient, marker);
    tracker.track(applicantId);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await workflowCard.getByRole("button", { name: "Exportbereit markieren" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Exportbereit markieren" }).click();
    await expect(workflowCard.getByText("Exportbereit", { exact: true })).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      workflowCard.getByRole("button", { name: "Dokumente herunterladen" }).click(),
    ]);

    expect(download.suggestedFilename()).toMatch(
      new RegExp(`^${firstName}_${lastName}_\\d{4}-\\d{2}-\\d{2}_Export\\.zip$`),
    );

    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const zipBytes = await readFile(downloadPath!);
    const zip = await JSZip.loadAsync(zipBytes);
    const fileNames = Object.keys(zip.files);

    expect(fileNames).toContain("Dokumente/e2e-export-identity.png");
    expect(fileNames.every((name) => name === "Dokumente/" || name.startsWith("Dokumente/"))).toBe(true);
    // Never a ZIP or a PDF inside the ZIP.
    expect(fileNames.some((name) => name.endsWith(".zip"))).toBe(false);
    expect(fileNames.some((name) => name.endsWith(".pdf"))).toBe(false);

    // History: exactly one append-only row, version 1.
    const { data: historyRows } = await serviceClient
      .from("applicant_export_history")
      .select("export_version, generated_filename")
      .eq("applicant_id", applicantId);
    expect(historyRows).toHaveLength(1);
    expect(historyRows![0].export_version).toBe(1);
    expect(historyRows![0].generated_filename).toBe(download.suggestedFilename());

    // Workflow-neutral: still Exportbereit, and the button is still
    // there — downloading the ZIP is not a one-way action any more.
    await page.reload();
    await expect(workflowCard.getByText("Exportbereit", { exact: true })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Dokumente herunterladen" })).toBeVisible();

    // Re-downloading increments the version exactly like before —
    // through the same UI control this time, not only the RPC.
    const [secondDownload] = await Promise.all([
      page.waitForEvent("download"),
      workflowCard.getByRole("button", { name: "Dokumente herunterladen" }).click(),
    ]);
    expect(secondDownload.suggestedFilename()).toBe(download.suggestedFilename());
    const { data: historyAfterSecond } = await serviceClient
      .from("applicant_export_history")
      .select("export_version")
      .eq("applicant_id", applicantId)
      .order("export_version", { ascending: true });
    expect(historyAfterSecond!.map((r) => r.export_version)).toEqual([1, 2]);

    // Once the applicant is exported (via a confirmed Zvoove export,
    // covered by its own dedicated spec — simulated here via the
    // dedicated test-only helper rather than driving the real Zvoove
    // HTTP flow through the UI; service_role has no UPDATE grant on
    // applicant_office_workflow, by design, so this cannot be done
    // through the ordinary serviceClient REST client), the ZIP button
    // must remain available and still workflow-neutral (Ticket T9.4
    // locked decision).
    await setApplicantWorkflowExportedForTest(dbPool, applicantId);
    await page.reload();
    await expect(workflowCard.getByText("Exportiert", { exact: true })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Dokumente herunterladen" })).toBeVisible();

    const [thirdDownload] = await Promise.all([
      page.waitForEvent("download"),
      workflowCard.getByRole("button", { name: "Dokumente herunterladen" }).click(),
    ]);
    expect(thirdDownload.suggestedFilename()).toBe(download.suggestedFilename());
    await page.reload();
    await expect(workflowCard.getByText("Exportiert", { exact: true })).toBeVisible();
  });

  test("an applicant not yet export_ready shows no Dokumente herunterladen button", async ({ page, serviceClient, tracker }) => {
    const marker = `e2oexp-notready${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId);
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      }),
    );

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const workflowCard = page.locator("section", { hasText: "Prüfstatus" });
    await expect(workflowCard.getByText("Neu", { exact: true })).toBeVisible();
    await expect(workflowCard.getByRole("button", { name: "Dokumente herunterladen" })).toHaveCount(0);
  });
});
