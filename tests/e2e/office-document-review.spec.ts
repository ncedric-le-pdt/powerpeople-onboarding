import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createSyntheticApplicant, saveValidEmployment, saveValidPersonalData } from "../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";

// Ticket 5.13.3: document review actions on the Office applicant detail
// page. Document fixtures (upload/replacement) go through the real
// backend RPCs via the service-role test client — same convention
// already used by tests/e2e/office-applicant-detail.spec.ts — since
// driving a full applicant-side upload through the browser would be
// re-testing Ticket 5.8.x's already-covered upload UI, not this
// ticket's own scope.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

test.describe("Office document review", () => {
  // Same shared-account contention as every other Office E2E spec —
  // serial execution for the same documented reason.
  test.describe.configure({ mode: "serial" });

  test("an unauthenticated visitor cannot reach the detail page or any review action", async ({ page }) => {
    await page.goto(`/office/applicants/${randomUUID()}`);
    await expect(page).toHaveURL(/\/office\/login$/);
  });

  test("full review flow: open, verify, reject with reason, applicant replaces, Office sees history", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2edoc${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await saveValidPersonalData(serviceClient, applicantId, {
      firstName: `${marker}Anna`,
      lastName: "Muster",
      nationality: "Deutschland",
    });
    // A university student has two reviewable documents: the enrollment
    // certificate and the Infektionsschutzbelehrung.
    await saveValidEmployment(serviceClient, applicantId, { currentStatus: "university_student" });
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });

    const { data: reqs } = await serviceClient
      .from("applicant_document_requirements")
      .select("id, document_type")
      .eq("applicant_id", applicantId)
      .in("document_type", ["university_enrollment_certificate", "infection_protection_instruction"]);
    const enrollmentReq = reqs!.find((r) => r.document_type === "university_enrollment_certificate")!.id as string;
    const infectionReq = reqs!.find((r) => r.document_type === "infection_protection_instruction")!.id as string;

    const fixture = tinyPngFixture();

    async function uploadAndConfirm(requirementId: string, filename: string, replacedDocumentId: string | null) {
      const prep = (
        await serviceClient.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: replacedDocumentId,
        })
      ).data![0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(serviceClient, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      if (replacedDocumentId) {
        await serviceClient.rpc("confirm_document_replacement", {
          p_applicant_id: applicantId,
          p_new_document_id: prep.document_id,
          p_replaced_document_id: replacedDocumentId,
        });
      } else {
        await serviceClient.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });
      }
      return prep;
    }

    const enrollmentDoc = await uploadAndConfirm(enrollmentReq, "immatrikulation.png", null);
    const infectionDoc = await uploadAndConfirm(infectionReq, "belehrung.png", null);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    // 1-2. Office opens the applicant detail page and opens/downloads
    // the current enrollment certificate via a real short-lived signed URL.
    const enrollmentRow = page.getByRole("row", { name: /Immatrikulationsbescheinigung/ });
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      enrollmentRow.getByRole("button", { name: "Öffnen" }).click(),
    ]);
    await popup.waitForURL(/token=/, { timeout: 10_000 });
    expect(popup.url()).toContain("token=");
    await popup.close();

    // 3-4. Verify the enrollment certificate; status becomes Geprüft and the
    // review actions disappear.
    await enrollmentRow.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(page.getByRole("row", { name: /Immatrikulationsbescheinigung/ })).toContainText("Geprüft");
    await expect(
      page.getByRole("row", { name: /Immatrikulationsbescheinigung/ }).getByRole("button", { name: "Als geprüft markieren" }),
    ).toHaveCount(0);

    // 5-6. Reject the infection-protection document with a reason.
    // Every document row mounts its own RejectDocumentDialog instance
    // (only the clicked row's is ever open) — page-level locators for
    // the dialog's contents would match both rows' instances and hit
    // Playwright's strict mode, so every dialog interaction below is
    // scoped to infectionRow, same as the verify step already scopes
    // to enrollmentRow.
    const infectionRow = page.getByRole("row", { name: /Infektionsschutzbelehrung/ });
    await infectionRow.getByRole("button", { name: "Ablehnen" }).click();
    await expect(infectionRow.getByRole("heading", { name: "Dokument ablehnen" })).toBeVisible();
    await infectionRow.getByLabel(/Ablehnungsgrund/).fill("Dokument ist unleserlich");
    await infectionRow.getByRole("button", { name: "Dokument ablehnen" }).click();

    await expect(infectionRow.getByRole("heading", { name: "Dokument ablehnen" })).toHaveCount(0);
    await expect(page.getByText("Abgelehnt")).toBeVisible();
    await expect(page.getByText("Ablehnungsgrund:")).toBeVisible();
    await expect(page.getByText("Dokument ist unleserlich")).toBeVisible();

    // 7. Applicant replaces the rejected document.
    await uploadAndConfirm(infectionReq, "belehrung-neu.png", infectionDoc.document_id);

    // 8. Office sees the replacement as current (awaiting review again)
    // and the old rejected version preserved in history.
    await page.reload();
    await expect(page.getByRole("row", { name: /Infektionsschutzbelehrung/ })).toContainText("Hochgeladen");
    await expect(
      page.getByRole("row", { name: /Infektionsschutzbelehrung/ }).getByRole("button", { name: "Als geprüft markieren" }),
    ).toBeVisible();
    // Scoped to the <main> landmark, not a bare page.getByText("Verlauf")
    // — the Office sidebar's own "Exportverlauf" nav link (Batch Export
    // + Export History ticket) is present on every Office page and
    // substring-matches "Verlauf" too; <main> excludes the <aside>
    // sidebar entirely, so this only ever matches the document
    // history's own heading. exact: true additionally excludes the
    // Reminder & Missing Documents Workflow ticket's own
    // "Kommunikationsverlauf" trigger button and dialog heading, which
    // also live in <main> and also substring-match "Verlauf".
    await expect(page.getByRole("main").getByText("Verlauf", { exact: true })).toBeVisible();
    await expect(page.getByText("belehrung.png")).toBeVisible();

    // 9. Cross-applicant document IDs cannot be mutated — a document
    // belonging to this applicant is rejected as not-found under a
    // different applicant id, never silently reassigned or mutated.
    const { applicantId: otherApplicantId } = await createSyntheticApplicant(serviceClient, {
      email: `${marker}-other@example.invalid`,
    });
    tracker.track(otherApplicantId);
    const crossResult = await serviceClient.rpc("office_verify_applicant_document", {
      p_applicant_id: otherApplicantId,
      p_document_id: enrollmentDoc.document_id,
      p_office_user_id: "00000000-0000-0000-0000-000000000000",
      p_office_branch: "Mannheim",
    });
    expect(crossResult.error?.code).toBe("P0002");
    const { data: unaffectedRow } = await serviceClient
      .from("applicant_documents")
      .select("status")
      .eq("id", enrollmentDoc.document_id)
      .single();
    expect(unaffectedRow!.status).toBe("verified");
  });
});
