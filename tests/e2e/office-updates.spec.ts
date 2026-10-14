import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { completeEuApplicantProfile, createSyntheticApplicant } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";

// "Aktualisierung" queue page (/office/updates): a document rejected by Office shows up
// as "Nachreichung offen", the replacement flips it to "Nachgereicht", a
// verified replacement removes the applicant, and the row opens the
// normal Office applicant detail page. No email is sent: the rejection is
// recorded through the production RPC and its notification stays 'claimed'
// (then 'failed') — RESEND_API_KEY is empty in this environment.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;
const DOC_TYPE = "infection_protection_instruction";

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office dashboard Aktualisierung queue", () => {
  test.describe.configure({ mode: "serial" });

  test("rejected → Nachreichung offen (email failed) → Nachgereicht → verified → gone; row opens the applicant", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2eakt${randomUUID().slice(0, 8)}`;
    const {
      data: { users: officeUsers },
    } = await serviceClient.auth.admin.listUsers();
    const officeUserId = officeUsers.find((u) => u.email === OFFICE_EMAIL)!.id;

    const { applicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}@example.invalid`,
    });
    tracker.track(applicantId);
    await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
    await serviceClient.rpc("update_personal_data", {
      p_applicant_id: applicantId,
      p_first_name: `${marker}Anna`,
      p_last_name: "Queue",
      p_date_of_birth: "1990-05-15",
      p_place_of_birth: "Berlin",
      p_country_of_birth: "Deutschland",
      p_nationality: "Deutschland",
      p_salutation: "Herr",
      p_gender: "Weiblich",
      p_marital_status: "Ledig",
      p_branch: "Mannheim",
    });
    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", DOC_TYPE);
    const requirementId = reqs![0].id as string;

    async function upload(replacedId: string | null, confirm: "upload" | "replacement"): Promise<string> {
      const fixture = tinyPngFixture();
      const prep = (
        await serviceClient.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: fixture.filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: replacedId,
        })
      ).data![0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(serviceClient, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      expectRpcSuccess(
        confirm === "upload"
          ? await serviceClient.rpc("confirm_document_upload", {
              p_applicant_id: applicantId,
              p_document_id: prep.document_id,
            })
          : await serviceClient.rpc("confirm_document_replacement", {
              p_applicant_id: applicantId,
              p_new_document_id: prep.document_id,
              p_replaced_document_id: replacedId,
            }),
      );
      return prep.document_id;
    }

    const documentId = await upload(null, "upload");
    expectRpcSuccess(
      await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "test-v1",
      }),
    );

    await loginOffice(page);
    // The row is a list item whose applicant name is a stretched link (the whole row opens the applicant).
    const rowLink = () => page.getByRole("main").getByRole("listitem").filter({ hasText: `${marker}Anna Queue` });
    const openRow = () => page.getByRole("main").getByRole("link", { name: new RegExp(`${marker}Anna Queue`) });

    // The dashboard is a summary: no queue rows, the card leads to /office/updates.
    await page.goto("/office");
    // (The applicant may legitimately appear in "Neu eingereicht" on a fresh
    // database; what must be absent is the queue itself.)
    await expect(page.getByRole("heading", { name: "Aktualisierung", exact: true })).toHaveCount(0);
    await expect(page.getByText("Nachreichung offen")).toHaveCount(0);
    await page.getByRole("main").locator('a[href="/office/updates"]').click();
    await expect(page).toHaveURL(/\/office\/updates$/);
    await expect(page.getByRole("heading", { name: "Aktualisierung", exact: true })).toBeVisible();

    // Normal applicant, nothing rejected: not in the queue.
    await page.goto("/office/updates");
    await expect(rowLink()).toHaveCount(0);

    // Office rejects (production RPC).
    const rejected = (
      expectRpcSuccess(
        await serviceClient.rpc("office_reject_document_and_request_replacement", {
          p_applicant_id: applicantId,
          p_document_id: documentId,
          p_office_user_id: officeUserId,
          p_rejection_reason: "Unleserlich.",
          p_office_branch: "Mannheim",
        }),
      ) as { reminder_id: string }[]
    )[0];
    await page.goto("/office/updates");
    await expect(rowLink().getByText("Infektionsschutzbelehrung")).toBeVisible();
    await expect(rowLink().getByText("Nachreichung offen")).toBeVisible();
    await expect(rowLink().getByText("E-Mail fehlgeschlagen")).toHaveCount(0);

    // Opening the applicant from the queue and going back returns to
    // Aktualisierung, not to Bewerber:innen.
    await openRow().click();
    await expect(page).toHaveURL(/\/office\/applicants\/[0-9a-f-]+\?from=updates$/);
    await page.getByRole("link", { name: "Zurück zur Aktualisierung" }).click();
    await expect(page).toHaveURL(/\/office\/updates$/);

    // The email failed → visible on the same row.
    expectRpcSuccess(
      await serviceClient.rpc("finalize_document_rejection_notification", {
        p_reminder_id: rejected.reminder_id,
        p_status: "failed",
        p_recovery_token_id: null,
      }),
    );
    await page.goto("/office/updates");
    await expect(rowLink().getByText("E-Mail fehlgeschlagen")).toBeVisible();

    // Applicant replaces → Nachgereicht.
    const replacementId = await upload(documentId, "replacement");
    await page.goto("/office/updates");
    await expect(rowLink().getByText("Nachgereicht")).toBeVisible();
    await expect(rowLink().getByText("Nachreichung offen")).toHaveCount(0);

    // Row opens the normal applicant detail page.
    await openRow().click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants/${applicantId}\\?from=updates$`));
    await expect(page.getByRole("heading", { name: `${marker}Anna Queue` })).toBeVisible();

    // Office verifies → the applicant leaves the queue.
    expectRpcSuccess(
      await serviceClient.rpc("office_verify_applicant_document", {
        p_office_branch: "Mannheim",
        p_applicant_id: applicantId,
        p_document_id: replacementId,
        p_office_user_id: officeUserId,
      }),
    );
    await page.goto("/office/updates");
    await expect(rowLink()).toHaveCount(0);
  });
});
