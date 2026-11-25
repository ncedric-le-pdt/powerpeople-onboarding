import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  saveValidAdditionalInfo,
  saveValidAddress,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { mintReminderRecoveryToken, recoveryUrlPath } from "../helpers/e2e/recovery";
import { uploadInputFor } from "../helpers/e2e/documents";
import { tinyPngFixture } from "../helpers/storage";

// P1-B — Nachreichung / missing-document completion, end to end in the
// browser: continue past Documents without the Infektionsschutzbelehrung,
// see it listed on Review, submit anyway, get a proper thank-you, come
// back through the reminder link, upload it, get a completion
// confirmation — and Office sees "missing" before and "complete" after.
//
// RESEND_API_KEY is "" in this environment (playwright.config.ts), so the
// automatic reminder's own send is simulated exactly the way
// document-reminders.spec.ts already does it: the same claim/finalize
// RPCs runAutomaticReminders() calls, plus a reminder recovery token
// minted through the production RPC. No email is sent.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const INFECTION = "Infektionsschutzbelehrung";

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Nachreichung of missing documents after submission", () => {
  test("submit without a required document, return via the reminder link, supply it, and see the completion confirmation", async ({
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
    expectRpcSuccess(await saveValidEmploymentV2(serviceClient, applicant.applicantId, { desiredStartDate: "2027-01-01" }));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId));

    // 1. Documents: continue with the required document still missing.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await expect(page.getByText(/Fehlende Dokumente können Sie auch später noch nachreichen\./)).toBeVisible();
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/review$`));

    // 2. Review names what is missing and still allows submission.
    const missingNotice = page.getByText("Noch fehlende Dokumente:").locator("xpath=..");
    await expect(missingNotice).toContainText(INFECTION);
    await page
      .getByRole("checkbox", { name: "Ich bestätige, dass ich die vorstehenden Angaben selbst gemacht habe und die Angaben vollständig und richtig sind. Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden." })
      .check();
    await page.getByRole("checkbox", { name: /Datenschutzerklärung/ }).check();
    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();

    // 3. Thank-you, with the outstanding document still recorded.
    await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible({
      timeout: 15_000,
    });
    const outstandingNotice = page.getByText("Folgende Dokumente fehlen noch:").locator("xpath=..");
    await expect(outstandingNotice).toContainText(INFECTION);
    await expect(outstandingNotice).toContainText(
      "Sobald wir diese Dokumente benötigen, senden wir Ihnen per E-Mail einen Link zum Hochladen.",
    );
    await expect(page.getByRole("button", { name: "Angaben verbindlich absenden" })).toHaveCount(0);

    // 4. Office: submitted, document still missing.
    await loginOffice(page);
    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await expect(page.getByText(`Fehlende Dokumente: ${INFECTION}`)).toBeVisible();

    // 5. The first automatic reminder (one day after submission, lists every missing document) is sent
    //    (simulated, see header).
    const claimed = expectRpcSuccess(
      await serviceClient.rpc("claim_automatic_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_category: "standard",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["infection_protection_instruction"],
      }),
    ) as { reminder_id: string }[];
    const minted = await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    expectRpcSuccess(
      await serviceClient.rpc("finalize_automatic_document_reminder", {
        p_reminder_id: claimed[0].reminder_id,
        p_expected_category: "standard",
        p_status: "sent",
        p_recovery_token_id: minted.recoveryTokenId,
      }),
    );

    // 6. Return through the existing reminder link → Documents, with only
    //    the requested document uploadable.
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+\/documents$/);
    await expect(
      page.getByText(/Sie können nur die unten gekennzeichneten, angeforderten Dokumente hochladen/),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Speichern und weiter" })).toHaveCount(0);

    const infectionPrompt = page
      .getByText(`Möchten Sie ${INFECTION} jetzt hochladen oder später nachreichen?`)
      .locator("xpath=..");
    if (await infectionPrompt.getByRole("button", { name: "Jetzt hochladen" }).isVisible()) {
      await infectionPrompt.getByRole("button", { name: "Jetzt hochladen" }).click();
    }
    const fixture = tinyPngFixture();
    await uploadInputFor(page, INFECTION).setInputFiles({
      name: "belehrung-nachgereicht.png",
      mimeType: fixture.mimeType,
      buffer: Buffer.from(fixture.bytes),
    });
    await expect(page.getByText("belehrung-nachgereicht.png")).toBeVisible({ timeout: 15_000 });

    // 7. Uploading alone does not finish the visit; the applicant ends it with "Fertig".
    await expect(page.getByText(/Vielen Dank/)).toHaveCount(0);
    await page.getByRole("button", { name: "Fertig" }).click();
    await expect(page.getByText("Vielen Dank! Wir haben Ihre hochgeladenen Dokumente erhalten.")).toBeVisible();
    await expect(page.getByText(/Noch ausstehend/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Fertig" })).toHaveCount(0);
    // A refresh keeps the confirmation.
    await page.reload();
    await expect(page.getByText("Vielen Dank! Wir haben Ihre hochgeladenen Dokumente erhalten.")).toBeVisible();

    // Unrelated submitted data stays locked.
    await page.goto(`/onboarding/${page.url().split("/onboarding/")[1].split("/")[0]}/review`);
    await expect(page.getByRole("link", { name: "Bearbeiten" })).toHaveCount(0);
    await expect(page.getByText("Folgende Dokumente fehlen noch:")).toHaveCount(0);

    // 8. Nothing missing any more → no further reminder, and Office sees it.
    const { data: candidates } = await serviceClient.rpc("internal_list_automatic_reminder_candidates", {
      p_category: "infection_protection",
    });
    expect((candidates as { applicant_id: string }[]).map((row) => row.applicant_id)).not.toContain(
      applicant.applicantId,
    );

    await page.goto(`/office/applicants/${applicant.applicantId}`);
    await expect(page.getByText("Alle erforderlichen Dokumente wurden hochgeladen.")).toBeVisible();
  });
});
