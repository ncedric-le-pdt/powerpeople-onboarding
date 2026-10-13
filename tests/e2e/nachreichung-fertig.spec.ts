import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { completeNonEuApplicantProfile } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { mintReminderRecoveryToken, recoveryUrlPath } from "../helpers/e2e/recovery";
import { uploadSideInputFor } from "../helpers/e2e/documents";
import { tinyPngFixture } from "../helpers/storage";

// Explicit "Fertig" for a Nachreichung visit, in the browser: three
// documents are requested, the applicant supplies only one and finishes.
// Uploading never shows the thank-you by itself; Fertig works with a
// partial upload; the confirmation names what is still outstanding; a
// refresh keeps it; nothing is verified, exported or emailed (Resend is
// blank in this environment, and the request is recorded directly).

type Fixtures = {
  context: Parameters<typeof createAndLoginApplicant>[0];
  baseURL: string | undefined;
  serviceClient: Parameters<typeof createAndLoginApplicant>[1];
  dbPool: import("pg").Pool;
  tracker: { track: (id: string) => void };
};

/** Submitted non-EU applicant; Office has requested Aufenthaltstitel, Arbeitserlaubnis and Infektionsschutzbelehrung. */
async function submittedWithThreeRequests({ context, baseURL, serviceClient, dbPool, tracker }: Fixtures) {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await completeNonEuApplicantProfile(
      serviceClient,
      applicant.applicantId,
      { residencePermitValidUntil: "2030-01-01", workPermitValidUntil: "2030-01-01" },
      { employmentV2: true },
    );
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicant.applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "test-v1",
      }),
    );
    const { rows: office } = await dbPool.query("select id from auth.users order by created_at limit 1");
    expectRpcSuccess(
      await serviceClient.rpc("office_record_document_reminder", {
        p_applicant_id: applicant.applicantId,
        p_sent_by: office[0].id,
        p_reminder_type: "office_missing_documents_request",
        p_recipient_email: applicant.email,
        p_missing_document_types: ["residence_permit", "work_permit", "infection_protection_instruction"],
        p_recovery_token_id: null,
        p_office_branch: "Mannheim",
      }),
    );
    const before = await dbPool.query(
      "select (select count(*)::int from public.applicant_document_reminders where applicant_id = $1) as reminders",
      [applicant.applicantId],
    );

  return { applicant, remindersBefore: before.rows[0].reminders as number };
}

test.describe("Nachreichung Fertig (0, partial and full completion)", () => {
  test("upload 1 of 3 requested documents → Fertig → honest confirmation; other 2 stay outstanding", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicant, remindersBefore } = await submittedWithThreeRequests({ context, baseURL, serviceClient, dbPool, tracker });

    // Applicant follows the (simulated) emailed link.
    const minted = await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+\/documents$/);

    // Nothing uploaded yet: Fertig is already available, but no thank-you.
    await expect(page.getByRole("button", { name: "Fertig" })).toBeVisible();
    await expect(page.getByText(/Vielen Dank/)).toHaveCount(0);

    // Upload only the Aufenthaltstitel.
    const fixture = tinyPngFixture();
    const prompt = page.getByText("Möchten Sie Aufenthaltstitel jetzt hochladen oder später nachreichen?").locator("xpath=..");
    if (await prompt.getByRole("button", { name: "Jetzt hochladen" }).isVisible()) {
      await prompt.getByRole("button", { name: "Jetzt hochladen" }).click();
    }
    await uploadSideInputFor(page, "Aufenthaltstitel", "Vorderseite").setInputFiles({
      name: "aufenthalt.png",
      mimeType: fixture.mimeType,
      buffer: Buffer.from(fixture.bytes),
    });
    await expect(page.getByText("aufenthalt.png")).toBeVisible({ timeout: 15_000 });

    // The upload alone is not a completion.
    await expect(page.getByText(/Vielen Dank/)).toHaveCount(0);
    const fertig = page.getByRole("button", { name: "Fertig" });
    await expect(fertig).toBeVisible();
    await fertig.scrollIntoViewIfNeeded();
    const box = await fertig.boundingBox();
    const viewport = page.viewportSize()!;
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);

    await fertig.click();
    const status = page.getByRole("status").filter({ hasText: "Vielen Dank" });
    await expect(status).toContainText("Wir haben Ihre hochgeladenen Dokumente erhalten.");
    await expect(status).toContainText("Noch ausstehend");
    await expect(status).toContainText("Arbeitserlaubnis");
    await expect(status).toContainText("Infektionsschutzbelehrung");
    await expect(status).not.toContainText("Aufenthaltstitel");
    await expect(status).not.toContainText("nichts weiter tun");
    await expect(page.getByRole("button", { name: "Fertig" })).toHaveCount(0);

    // Refresh keeps a sensible state; the other requests are still open for upload.
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: "Vielen Dank" })).toContainText("Noch ausstehend");
    await expect(page.getByText("Möchten Sie Arbeitserlaubnis jetzt hochladen oder später nachreichen?")).toBeVisible();

    // No side effects: nothing verified, exported or emailed; applicant still submitted.
    const { rows } = await dbPool.query(
      `select (select count(*)::int from public.applicant_document_reminders where applicant_id = $1) as reminders,
              (select count(*)::int from public.applicant_documents where applicant_id = $1 and status = 'verified') as verified,
              (select status from public.applicants where id = $1) as status`,
      [applicant.applicantId],
    );
    expect(rows[0]).toEqual({ reminders: remindersBefore, verified: 0, status: "submitted" });
  });

  test("upload 0 of 3 requested documents → Fertig → session finished, all 3 still outstanding", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const { applicant, remindersBefore } = await submittedWithThreeRequests({ context, baseURL, serviceClient, dbPool, tracker });

    const minted = await mintReminderRecoveryToken(serviceClient, applicant.applicantId);
    await page.goto(recoveryUrlPath(minted.rawToken));
    await page.getByRole("button", { name: "Onboarding fortsetzen" }).click();
    await expect(page).toHaveURL(/\/onboarding\/[^/]+\/documents$/);

    // Nothing uploaded; Fertig is available and clearly visible (also on mobile).
    const fertig = page.getByRole("button", { name: "Fertig" });
    await expect(fertig).toBeVisible();
    await fertig.scrollIntoViewIfNeeded();
    const box = await fertig.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);

    await fertig.click();
    const status = page.getByRole("status").filter({ hasText: "Vielen Dank" });
    await expect(status).toContainText("Wir haben Ihre Rückmeldung erhalten.");
    await expect(status).toContainText("Noch ausstehend");
    for (const label of ["Aufenthaltstitel", "Arbeitserlaubnis", "Infektionsschutzbelehrung"]) {
      await expect(status).toContainText(label);
    }
    await expect(status).toContainText("später nachreichen");
    await expect(status).not.toContainText("nichts weiter tun");
    await expect(page.getByRole("button", { name: "Fertig" })).toHaveCount(0);

    // Persisted: a refresh keeps it. Nothing else changed.
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: "Vielen Dank" })).toContainText("Noch ausstehend");
    const { rows } = await dbPool.query(
      `select (select count(*)::int from public.applicant_document_reminders where applicant_id = $1) as reminders,
              (select count(*)::int from public.applicant_documents where applicant_id = $1) as documents,
              (select status from public.applicants where id = $1) as status`,
      [applicant.applicantId],
    );
    expect(rows[0]).toEqual({ reminders: remindersBefore, documents: 0, status: "submitted" });
  });
});
