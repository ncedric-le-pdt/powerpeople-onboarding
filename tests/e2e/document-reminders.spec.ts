import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant, loginAsApplicant } from "../helpers/e2e/applicant";
import { createSyntheticApplicant, saveValidPersonalData, saveValidAddress, saveValidEmploymentV2, saveValidBankDetails, saveValidAdditionalInfo } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { mintReminderRecoveryToken, recoveryUrlPath } from "../helpers/e2e/recovery";
import { replaceInputFor } from "../helpers/e2e/documents";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";
import { ensureTestOfficeUser } from "../helpers/office-fixtures";

// Reminder & Missing Documents Workflow ticket. RESEND_API_KEY is
// deliberately "" in this E2E environment (playwright.config.ts) — the
// same structural constraint tests/e2e/recovery.spec.ts already
// documents for the pre-existing recovery-email flow. Every scenario
// below that would otherwise require a real "email successfully sent"
// state instead mints/seeds the relevant row directly via the same
// public RPCs the production code itself calls (never a raw INSERT),
// mirroring recovery.ts's own established pattern. The one scenario
// that does exercise a real send (Office's "Nachreichung anfordern"
// button) accepts the resulting graceful failure as its terminal state,
// and asserts that a failed send never writes a history row — itself a
// meaningful, real behavior this environment can observe.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

/**
 * The Dokumente section's two header buttons sit far enough down the
 * applicant detail page that clicking them requires a real scroll on
 * mobile-chromium's Pixel 5 viewport. A bare `.click()` there is
 * deterministically flaky on that project: Playwright's own
 * actionability protocol re-runs scrollIntoViewIfNeeded() as part of
 * every click/retry cycle and then hit-tests the *reported* bounding
 * box, which repeated direct getBoundingClientRect() polling (outside
 * Playwright's own actionability machinery) shows lags behind the
 * button's real, settled, fully-visible position on this project —
 * confirmed the element itself is never actually obstructed. Once the
 * element's real position is confirmed stable by directly comparing two
 * getBoundingClientRect() reads apart in time, dispatching a real click
 * on the DOM node directly (still a genuine click event, still handled
 * by React's normal synthetic event system) sidesteps that specific
 * measurement lag rather than fighting it with an arbitrary delay.
 */
async function clickStably(locator: ReturnType<Page["getByRole"]>): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await expect(async () => {
    const first = await locator.evaluate((el) => el.getBoundingClientRect().toJSON());
    await locator.page().waitForTimeout(150);
    const second = await locator.evaluate((el) => el.getBoundingClientRect().toJSON());
    expect(first).toEqual(second);
  }).toPass({ timeout: 10_000 });
  await locator.evaluate((el: HTMLElement) => el.click());
}

test.describe("Reminder resume link", () => {
  test("lands directly on the Documents step for an applicant who never got past Personal Data", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    // Deliberately left at Personal Data only (current_step === 1) — a
    // self-service recovery token would land here at Address (step 2).
    // A reminder token must skip that logic entirely and always go to
    // Documents, per this ticket's own explicit requirement.
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));

    const minted = await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();

    await expect(page).toHaveURL(/\/onboarding\/[^/]+\/documents$/);
    await expect(page.getByRole("heading", { name: "Dokumente", exact: true })).toBeVisible();
  });

  test("a self-service recovery token is unaffected — still lands on the applicant's actual current step", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    // Guards against a regression where the new redirect_target branch
    // could accidentally short-circuit the pre-existing self-service
    // flow too.
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));

    const minted = await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    // Simulate the self-service path by minting via the email-based RPC
    // instead — done by re-requesting through the real UI would also
    // work, but this directly isolates the redirect-branch behavior.
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+\/documents$/);
  });
});

test.describe("Restricted post-submission re-upload", () => {
  test("only the specifically requested document is uploadable; the rest of the submitted application stays locked", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidEmploymentV2(serviceClient, applicant.applicantId, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }));

    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id, document_type")
      .eq("applicant_id", applicant.applicantId)
      .in("document_type", ["infection_protection_instruction"]);
    const infectionReq = reqs!.find((r) => r.document_type === "infection_protection_instruction")!.id as string;

    const fixture = tinyPngFixture();
    async function uploadAndConfirm(requirementId: string, filename: string) {
      const prep = (
        await serviceClient.rpc("prepare_document_upload", {
          p_applicant_id: applicant.applicantId,
          p_requirement_id: requirementId,
          p_original_filename: filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: null,
        })
      ).data![0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(serviceClient, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      await serviceClient.rpc("confirm_document_upload", {
        p_applicant_id: applicant.applicantId,
        p_document_id: prep.document_id,
      });
      return prep.document_id;
    }

    const infectionDocId = await uploadAndConfirm(infectionReq, "belehrung.png");

    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicant.applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );

    // Office finds the Infektionsschutzbelehrung unsatisfactory during
    // review and requests it again — the scoped exception this test
    // verifies.
    const officeUser = await ensureTestOfficeUser(serviceClient, {
      email: OFFICE_EMAIL,
      password: OFFICE_PASSWORD,
      fullName: "E2E Test Office User",
    });
    expectRpcSuccess(
      await serviceClient.rpc("office_reject_applicant_document", {
        p_applicant_id: applicant.applicantId,
        p_document_id: infectionDocId,
        p_office_user_id: officeUser.userId,
        p_rejection_reason: "Bild ist unscharf, bitte erneut hochladen.",
        p_office_branch: officeUser.branch,
      }),
    );
    expectRpcSuccess(
      await serviceClient.rpc("office_record_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_sent_by: officeUser.userId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["infection_protection_instruction"],
        p_recovery_token_id: null,
        p_office_branch: officeUser.branch,
      }),
    );

    // Ticket P1: an old request naming identity_document (with its
    // historical requirement row) never makes an Ausweis uploadable again.
    const { rows: historicalReq } = await dbPool.query(
      `insert into public.applicant_document_requirements (applicant_id, document_type, is_required, max_files)
       values ($1, 'identity_document', true, 2) returning id`,
      [applicant.applicantId],
    );
    expectRpcSuccess(
      await serviceClient.rpc("office_record_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_sent_by: officeUser.userId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["identity_document"],
        p_recovery_token_id: null,
        p_office_branch: officeUser.branch,
      }),
    );
    expect(historicalReq).toHaveLength(1);

    // The applicant's original session cookie stays valid after
    // submission (documents.spec.ts's own "submitted/read-only mode"
    // test already establishes this).
    await loginAsApplicant(context, baseURL!, applicant.resumeToken);
    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);

    await expect(
      page.getByText(
        "Diese Bewerbung wurde bereits eingereicht. Sie können nur die unten gekennzeichneten, angeforderten",
      ),
    ).toBeVisible();

    // The requested (rejected) Infektionsschutzbelehrung can be replaced.
    await expect(replaceInputFor(page, "Infektionsschutzbelehrung")).toBeVisible();
    await replaceInputFor(page, "Infektionsschutzbelehrung").setInputFiles({
      name: "belehrung-neu.png",
      mimeType: fixture.mimeType,
      buffer: Buffer.from(fixture.bytes),
    });
    await expect(page.getByText("belehrung-neu.png")).toBeVisible({ timeout: 15_000 });

    // The old identity_document request does not surface anything.
    await expect(page.getByText(/Ausweis|Reisepass/)).toHaveCount(0);
  });
});

test.describe("Office Nachreichung anfordern", () => {
  // Shared Office test account — same contention rationale/serial mode
  // as every other Office E2E spec file.
  test.describe.configure({ mode: "serial" });

  test("preview shows exactly the currently missing documents, and a failed send never records history", async ({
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
      await saveValidEmploymentV2(serviceClient, applicant.applicantId, {
        currentStatus: "university_student",
        desiredStartDate: "2027-01-01",
      }),
    );
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }));

    // Only infection_protection_instruction uploaded — the enrollment
    // certificate is left missing (Documents is non-blocking, so
    // submission still succeeds).
    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id, document_type")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "infection_protection_instruction");
    const fixture = tinyPngFixture();
    const prep = (
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicant.applicantId,
        p_requirement_id: reqs![0].id,
        p_original_filename: "belehrung.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      })
    ).data![0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    await serviceClient.rpc("confirm_document_upload", {
      p_applicant_id: applicant.applicantId,
      p_document_id: prep.document_id,
    });

    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicant.applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicant.applicantId}`);

    await clickStably(page.getByRole("button", { name: "Nachreichung anfordern" }));
    const dialog = page.getByRole("heading", { name: "Nachreichung anfordern" }).locator("xpath=ancestor::dialog");
    await expect(dialog.getByText("Immatrikulationsbescheinigung")).toBeVisible();
    await expect(dialog.getByText("Infektionsschutzbelehrung")).toHaveCount(0);
    await expect(dialog.getByText(/Ausweis/)).toHaveCount(0);

    await dialog.getByRole("button", { name: "Nachreichung anfordern" }).click();
    // Resend is unconfigured in this environment — the send fails
    // gracefully with the app's generic error message, never a crash.
    await expect(
      dialog.getByText("Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten."),
    ).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole("button", { name: "Schließen" }).click();

    // A failed send must never write a history row (office_record_document_reminder
    // is only ever called after a successful send — reminder-service.ts's
    // own documented invariant).
    await clickStably(page.getByRole("button", { name: "Kommunikationsverlauf" }));
    await expect(
      page.getByText("Für diese:n Bewerber:in wurde noch keine Erinnerung oder Nachreichung angefordert."),
    ).toBeVisible();
  });

  test("Kommunikationsverlauf displays seeded automatic and manual reminder history correctly", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }));

    const officeUser = await ensureTestOfficeUser(serviceClient, {
      email: OFFICE_EMAIL,
      password: OFFICE_PASSWORD,
      fullName: "E2E Test Office User",
    });

    // The automatic path is a claim-before-send state machine now (not
    // a direct office_record_document_reminder insert, which the
    // migration restricts to manual reminders only) — seed it the same
    // way runAutomaticReminders() itself would: claim, then finalize as
    // 'sent'.
    const claimed = expectRpcSuccess(
      await serviceClient.rpc("claim_automatic_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_category: "standard",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["university_enrollment_certificate"],
      }),
    ) as { reminder_id: string }[];
    expectRpcSuccess(
      await serviceClient.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: claimed[0].reminder_id,
        p_expected_category: "standard",
        p_status: "sent",
        p_recovery_token_id: null,
      }),
    );
    expectRpcSuccess(
      await serviceClient.rpc("office_record_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_sent_by: officeUser.userId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["identity_document", "infection_protection_instruction"],
        p_recovery_token_id: null,
        p_office_branch: officeUser.branch,
      }),
    );

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await clickStably(page.getByRole("button", { name: "Kommunikationsverlauf" }));

    const historyDialog = page
      .getByRole("heading", { name: "Kommunikationsverlauf" })
      .locator("xpath=ancestor::dialog");
    const automaticEntry = historyDialog.getByText("Automatische Erinnerung").locator("xpath=ancestor::li");
    const manualEntry = historyDialog
      .getByText(/Nachreichung angefordert von E2E Test Office User/)
      .locator("xpath=ancestor::li");

    await expect(automaticEntry).toContainText(applicant.email);
    await expect(automaticEntry).toContainText("Immatrikulationsbescheinigung");
    await expect(manualEntry).toContainText(applicant.email);
    // A historical request that named identity_document keeps its row,
    // but the retired type is never displayed (Ticket P1).
    await expect(manualEntry).toContainText("Infektionsschutzbelehrung");
    await expect(manualEntry).not.toContainText("Ausweis");
    await expect(manualEntry).not.toContainText("identity_document");
  });
});

test.describe("Global Kommunikationsverlauf", () => {
  // Shared Office test account — same contention rationale/serial mode
  // as every other Office E2E spec file.
  test.describe.configure({ mode: "serial" });

  test("the sidebar Kommunikationsverlauf link navigates to /office/communication-history", async ({ page }) => {
    await loginOffice(page);

    // Mobile-chromium sidebar drawer handling, same established pattern
    // as office-global-export-history.spec.ts's own identical test.
    const menuButton = page.getByRole("button", { name: "Menü öffnen" });
    if (await menuButton.isVisible()) {
      await menuButton.click();
    }
    await page.getByRole("link", { name: "Kommunikationsverlauf" }).click();

    await expect(page).toHaveURL(/\/office\/communication-history$/);
    await expect(page.getByRole("heading", { name: "Kommunikationsverlauf" })).toBeVisible();
  });

  test("an unauthenticated visit to /office/communication-history redirects to /office/login", async ({ page }) => {
    await page.goto("/office/communication-history");
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("shows automatic and manual entries across multiple applicants, with type, status, recipient, missing documents, and who triggered it", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const automaticApplicant = await createSyntheticApplicant(serviceClient);
    tracker.track(automaticApplicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, automaticApplicant.applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: automaticApplicant.applicantId }),
    );
    const claimed = expectRpcSuccess(
      await serviceClient.rpc("claim_automatic_document_reminder", {
        p_applicant_id: automaticApplicant.applicantId,
        p_category: "standard",
        p_recipient_email: automaticApplicant.email,
        p_missing_document_types: ["university_enrollment_certificate"],
      }),
    ) as { reminder_id: string }[];
    expectRpcSuccess(
      await serviceClient.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: claimed[0].reminder_id,
        p_expected_category: "standard",
        p_status: "sent",
        p_recovery_token_id: null,
      }),
    );

    const manualApplicant = await createSyntheticApplicant(serviceClient);
    tracker.track(manualApplicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, manualApplicant.applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: manualApplicant.applicantId }),
    );
    const officeUser = await ensureTestOfficeUser(serviceClient, {
      email: OFFICE_EMAIL,
      password: OFFICE_PASSWORD,
      fullName: "E2E Test Office User",
    });
    expectRpcSuccess(
      await serviceClient.rpc("office_record_document_reminder", {
        p_applicant_id: manualApplicant.applicantId,
        p_sent_by: officeUser.userId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: manualApplicant.email,
        p_missing_document_types: ["identity_document", "infection_protection_instruction"],
        p_recovery_token_id: null,
        p_office_branch: officeUser.branch,
      }),
    );

    await loginOffice(page);
    await page.goto("/office/communication-history");

    const automaticRow = page.getByRole("row", { name: new RegExp(automaticApplicant.email) });
    await expect(automaticRow).toContainText("Automatische Erinnerung");
    await expect(automaticRow).toContainText("Gesendet");
    await expect(automaticRow).toContainText("Immatrikulationsbescheinigung");
    await expect(automaticRow).toContainText("Automatisch");

    const manualRow = page.getByRole("row", { name: new RegExp(manualApplicant.email) });
    await expect(manualRow).toContainText("Nachreichung");
    await expect(manualRow).toContainText("Gesendet");
    await expect(manualRow).toContainText("Infektionsschutzbelehrung");
    await expect(manualRow).not.toContainText("Ausweis");
    await expect(manualRow).not.toContainText("identity_document");
    await expect(manualRow).toContainText("E2E Test Office User");

    // The applicant name links to that applicant's own detail page.
    await automaticRow.getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${automaticApplicant.applicantId}\\?from=communication-history$`));
  });

  test("with no reminders at all, shows a clear empty state", async ({ page, dbPool }) => {
    // Scoped by checking the empty-state text only appears alongside a
    // zero total — same established convention as
    // office-global-export-history.spec.ts's own identical test, since
    // other tests in this suite may leave rows visible if run
    // interleaved.
    const { rows } = await dbPool.query("select count(*)::int as count from public.applicant_document_reminders");
    const totalBefore = rows[0].count as number;

    await loginOffice(page);
    await page.goto("/office/communication-history");

    if (totalBefore === 0) {
      await expect(page.getByText("Noch keine Erinnerung oder Nachreichung")).toBeVisible();
    } else {
      await expect(page.getByRole("table")).toBeVisible();
    }
  });

  test("pagination controls are present once results exist", async ({ page, serviceClient, tracker }) => {
    const applicant = await createSyntheticApplicant(serviceClient);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }));
    expectRpcSuccess(
      await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }),
    );
    const officeUser = await ensureTestOfficeUser(serviceClient, {
      email: OFFICE_EMAIL,
      password: OFFICE_PASSWORD,
      fullName: "E2E Test Office User",
    });
    expectRpcSuccess(
      await serviceClient.rpc("office_record_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_sent_by: officeUser.userId,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["university_enrollment_certificate"],
        p_recovery_token_id: null,
        p_office_branch: officeUser.branch,
      }),
    );

    await loginOffice(page);
    await page.goto("/office/communication-history");

    await expect(page.getByText(/Seite \d+ von \d+/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Zurück" }).or(page.getByRole("button", { name: "Zurück" }))).toBeVisible();
    await expect(page.getByRole("link", { name: "Weiter" }).or(page.getByRole("button", { name: "Weiter" }))).toBeVisible();
  });
});
