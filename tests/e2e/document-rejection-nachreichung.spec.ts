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
import { replaceInputFor } from "../helpers/e2e/documents";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";

// Office rejects a submitted applicant's document → Nachreichung opens for
// exactly that document in the same click, the notification is recorded,
// and the applicant can replace it. RESEND_API_KEY is "" in this
// environment (playwright.config.ts), so the rejection email cannot leave
// the process: this is also the end-to-end proof of the failure path —
// the rejection stands, access is open, the email is marked failed and
// Office gets a retry. The email's link is simulated with a reminder
// recovery token minted through the production RPC (same as
// nachreichung.spec.ts). No email is sent.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const INFECTION = "Infektionsschutzbelehrung";
const REASON = "Die Belehrung ist abgelaufen.";

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office document rejection opens Nachreichung", () => {
  test.describe.configure({ mode: "serial" });

  test("one Ablehnen click: rejection stored, access opened, failed email is retryable, applicant replaces only that document", async ({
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
      .eq("document_type", "infection_protection_instruction");
    const infectionReq = reqs![0].id as string;

    const fixture = tinyPngFixture();
    const prep = (
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicant.applicantId,
        p_requirement_id: infectionReq,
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

    // Before: the submitted applicant cannot replace anything.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
    await expect(replaceInputFor(page, INFECTION)).toHaveCount(0);

    // Office: a single Ablehnen → reason → confirm.
    await loginOffice(page);
    await page.goto(`/office/applicants/${applicant.applicantId}`);
    const row = page.getByRole("row", { name: /Infektionsschutzbelehrung/ });
    await row.getByRole("button", { name: "Ablehnen" }).click();
    await row.getByLabel(/Ablehnungsgrund/).fill(REASON);
    await row.getByRole("button", { name: "Dokument ablehnen" }).click();
    await expect(row.getByRole("heading", { name: "Dokument ablehnen" })).toHaveCount(0);
    await expect(page.getByText("Abgelehnt", { exact: true })).toBeVisible();

    // The email cannot be sent in this environment: recoverable, not rolled back.
    await expect(page.getByText(/E-Mail an die Bewerber:in konnte nicht gesendet werden/)).toBeVisible();
    await expect(page.getByRole("button", { name: "E-Mail erneut senden" })).toBeVisible();

    const { rows: reminders } = await dbPool.query(
      `select status, reminder_type, missing_document_types, rejected_document_id
         from public.applicant_document_reminders where applicant_id = $1`,
      [applicant.applicantId],
    );
    expect(reminders).toEqual([
      {
        status: "failed",
        reminder_type: "office_missing_documents_request",
        missing_document_types: ["infection_protection_instruction"],
        rejected_document_id: prep.document_id,
      },
    ]);

    // Retry is a controlled, single new attempt (fails again here: no Resend key).
    await page.getByRole("button", { name: "E-Mail erneut senden" }).click();
    await expect(page.getByText(/erneut nicht gesendet werden/)).toBeVisible();
    const { rows: afterRetry } = await dbPool.query(
      "select count(*)::int as n from public.applicant_document_reminders where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(afterRetry[0].n).toBe(1);

    // Applicant follows the (simulated) emailed link and lands on Documents.
    const minted = await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    // A later request email (another rejection, a manual request…) must not
    // kill this earlier link.
    await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+\/documents$/);
    await expect(page.getByText(REASON)).toBeVisible();
    await expect(
      page.getByText(/Sie können nur die unten gekennzeichneten, angeforderten Dokumente hochladen/),
    ).toBeVisible();

    // Only the rejected document is replaceable; the rest of the submission stays locked.
    await replaceInputFor(page, INFECTION).setInputFiles({
      name: "belehrung-neu.png",
      mimeType: fixture.mimeType,
      buffer: Buffer.from(fixture.bytes),
    });
    await expect(page.getByText("belehrung-neu.png")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Speichern und weiter" })).toHaveCount(0);

    // Applicant status untouched; the replacement is back in Office review.
    const { rows: statuses } = await dbPool.query(
      "select a.status, w.status as workflow_status from public.applicants a join public.applicant_office_workflow w on w.applicant_id = a.id where a.id = $1",
      [applicant.applicantId],
    );
    expect(statuses[0]).toEqual({ status: "submitted", workflow_status: "new" });

    await page.goto(`/office/applicants/${applicant.applicantId}`);
    const officeRow = page.getByRole("row", { name: /Infektionsschutzbelehrung/ });
    await expect(officeRow).toContainText("Hochgeladen");
    await expect(officeRow.getByRole("button", { name: "Als geprüft markieren" })).toBeVisible();
  });
});
