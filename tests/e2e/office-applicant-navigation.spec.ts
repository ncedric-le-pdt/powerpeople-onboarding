import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidPersonalData,
} from "../helpers/applicant-fixtures";
import type { Branch } from "@/lib/data/branches";

// Previous/Next applicant navigation on the Office detail page.
//
// Every fixture applicant carries a per-test random `marker` in its
// first name, and every list is opened with `search=<marker>` and a
// name sort, so the list order is fully determined by this test's own
// applicants regardless of other data in the shared local database.
// The shared test Office account is Mannheim; a Hannover applicant with
// the same marker must never be reachable. Like every E2E spec, this
// runs on both the desktop and the mobile-chromium (Pixel 5) project.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

function navigation(page: Page) {
  return page.getByRole("navigation", { name: "Bewerber:innen-Navigation" });
}

function previousControl(page: Page) {
  return navigation(page).getByRole("link", { name: "Vorherige Bewerber:in öffnen" });
}

function nextControl(page: Page) {
  return navigation(page).getByRole("link", { name: "Nächste Bewerber:in öffnen" });
}

async function expectPosition(page: Page, text: string): Promise<void> {
  await expect(navigation(page).getByText(text, { exact: true })).toBeVisible();
}

async function expectApplicantHeading(page: Page, name: string): Promise<void> {
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

test.describe("Office applicant Previous/Next navigation", () => {
  // Same shared-account contention as every other Office E2E spec.
  test.describe.configure({ mode: "serial" });

  test("walks the Bewerber:innen list in list order, disabled at both ends, never reaching another branch", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2enav${randomUUID().slice(0, 8)}`;

    async function applicant(lastName: string, branch: Branch): Promise<void> {
      const { applicantId } = await createSyntheticApplicant(serviceClient, {
        email: `${marker}-${lastName.toLowerCase()}@example.invalid`,
      });
      tracker.track(applicantId);
      const { error } = await saveValidPersonalData(serviceClient, applicantId, {
        firstName: `${marker}`,
        lastName,
        branch,
      });
      expect(error).toBeNull();
    }

    await applicant("Aaa", "Mannheim");
    // Sorts between Aaa and Bbb by name — if branch scoping ever leaked,
    // it would show up as Aaa's Next.
    await applicant("Abb", "Hannover");
    await applicant("Bbb", "Mannheim");
    await applicant("Ccc", "Mannheim");

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}&sort=name&dir=asc`);
    await page.getByRole("link", { name: `${marker} Aaa öffnen` }).click();

    await expectApplicantHeading(page, `${marker} Aaa`);
    await expect(page).toHaveURL(new RegExp(`search=${marker}`));
    await expect(navigation(page).getByRole("button", { name: "Vorherige Bewerber:in öffnen" })).toBeDisabled();
    await expectPosition(page, "1 von 3");
    // Runs on both the desktop and the mobile-chromium project: the
    // controls must be reachable without scrolling sideways.
    await expect(nextControl(page)).toBeInViewport();

    await nextControl(page).click();
    await expectApplicantHeading(page, `${marker} Bbb`);
    await expectPosition(page, "2 von 3");

    await nextControl(page).click();
    await expectApplicantHeading(page, `${marker} Ccc`);
    await expectPosition(page, "3 von 3");
    await expect(navigation(page).getByRole("button", { name: "Nächste Bewerber:in öffnen" })).toBeDisabled();

    await previousControl(page).click();
    await expectApplicantHeading(page, `${marker} Bbb`);
    await previousControl(page).click();
    await expectApplicantHeading(page, `${marker} Aaa`);
    await expect(page.getByText(`${marker} Abb`)).toHaveCount(0);

    // Back returns to the Bewerber:innen list with its filters/sort intact.
    await page.getByRole("link", { name: "Zurück zu Bewerber:innen" }).click();
    await expect(page).toHaveURL(new RegExp(`/office/applicants\\?search=${marker}&sort=name&dir=asc$`));
  });

  test("from the Neu list, Previous/Next only walks applicants with workflow status Neu", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const marker = `e2enavneu${randomUUID().slice(0, 8)}`;

    const {
      data: { users: officeUsers },
    } = await serviceClient.auth.admin.listUsers();
    const officeUserId = officeUsers.find((u) => u.email === OFFICE_EMAIL)!.id;

    async function submittedApplicant(lastName: string): Promise<string> {
      const { applicantId } = await createSyntheticApplicant(serviceClient, {
        email: `${marker}-${lastName.toLowerCase()}@example.invalid`,
      });
      tracker.track(applicantId);
      await completeEuApplicantProfile(serviceClient, applicantId, { employmentV2: true });
      const personal = await saveValidPersonalData(serviceClient, applicantId, { firstName: marker, lastName });
      expect(personal.error).toBeNull();
      const { error } = await serviceClient.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      });
      expect(error).toBeNull();
      return applicantId;
    }

    await submittedApplicant("Aaa");
    const notNewId = await submittedApplicant("Bbb");
    await submittedApplicant("Ccc");

    // Bbb leaves "Neu" — it must be skipped by Previous/Next.
    const { error } = await serviceClient.rpc("office_transition_applicant_workflow", {
      p_applicant_id: notNewId,
      p_target_status: "missing_info_requested",
      p_office_user_id: officeUserId,
      p_clarification_reason: "Bitte Steuer-ID nachreichen",
      p_office_branch: "Mannheim",
    });
    expect(error).toBeNull();

    await loginOffice(page);
    await page.goto(`/office/applicants?search=${marker}&workflowStatus=new&sort=name&dir=asc`);
    await page.getByRole("link", { name: `${marker} Aaa öffnen` }).click();

    await expectApplicantHeading(page, `${marker} Aaa`);
    await expect(page).toHaveURL(/workflowStatus=new/);
    await expectPosition(page, "1 von 2");

    await nextControl(page).click();
    await expectApplicantHeading(page, `${marker} Ccc`);
    await expect(page).toHaveURL(/workflowStatus=new/);
    await expect(navigation(page).getByRole("button", { name: "Nächste Bewerber:in öffnen" })).toBeDisabled();

    await previousControl(page).click();
    await expectApplicantHeading(page, `${marker} Aaa`);
  });

  test("a detail page opened without list context shows no Previous/Next", async ({ page, serviceClient, tracker }) => {
    const { applicantId } = await createSyntheticApplicant(serviceClient, {
      email: `e2enavbare${randomUUID().slice(0, 8)}@example.invalid`,
    });
    tracker.track(applicantId);
    await saveValidPersonalData(serviceClient, applicantId, { firstName: "Ohne", lastName: "Kontext" });

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    await expectApplicantHeading(page, "Ohne Kontext");
    await expect(page.getByRole("navigation", { name: "Bewerber:innen-Navigation" })).toHaveCount(0);
    // No origin known → safe fallback to Bewerber:innen.
    await expect(page.getByRole("link", { name: "Zurück zu Bewerber:innen" })).toHaveAttribute(
      "href",
      "/office/applicants",
    );
  });
});
