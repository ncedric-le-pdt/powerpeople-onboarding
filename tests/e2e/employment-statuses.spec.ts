import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { uploadInputFor } from "../helpers/e2e/documents";
import { saveValidPersonalData, saveValidAddress } from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// Ticket 5.12.5 section 8: focused specs per employment-status branch,
// seeded via the real RPCs (never a direct INSERT) up through Address so
// each test starts directly on the Employment step instead of repeating
// the whole journey. Real browser interaction only for the Employment
// step's own behavior under test.
async function seedToEmployment(
  serviceClient: Parameters<typeof saveValidPersonalData>[0],
  applicantId: string,
) {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
}

// T2: every applicant now also answers the Vorbeschäftigung and the
// Kurzfristige-Beschäftigung question. Answers both with "Nein" so the
// pre-T2 branch tests below keep exercising exactly what they did.
async function answerT2DefaultQuestions(page: import("@playwright/test").Page) {
  await page.getByLabel(/Personaldienstleistungsunternehmen \(Zeitarbeit\) beschäftigt/).selectOption({ label: "Nein" });
  await page.getByLabel(/Waren Sie im Jahr \d{4} bereits kurzfristig beschäftigt\?/).selectOption({ label: "Nein" });
}

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test.describe("Employment status branches", () => {
  const simpleStatuses: { value: string; label: string }[] = [
    // employed (Hauptbeschäftigung) and working_student (Werkstudent)
    // now require an employer — covered by the T2 tests below.
    { value: "job_seeking", label: "Arbeitssuchend" },
  ];

  for (const status of simpleStatuses) {
    test(`currentStatus=${status.value} saves without any extra required field`, async ({
      page,
      context,
      baseURL,
      serviceClient,
      tracker,
    }) => {
      const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
      tracker.track(applicant.applicantId);
      await seedToEmployment(serviceClient, applicant.applicantId);

      await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
      await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: status.label });
      await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
      await answerT2DefaultQuestions(page);
      await page.getByRole("button", { name: "Speichern und weiter" }).click();

      await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
    });
  }

  test("currentStatus=other requires an explanation", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Sonstiges" });
    await expect(page.getByLabel("Sonstiger Status", { exact: false })).toBeVisible();
    await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
    await answerT2DefaultQuestions(page);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();

    await expect(page.getByText("Bitte beschreiben Sie Ihren aktuellen Status.")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/employment$`));

    await page.getByLabel("Sonstiger Status", { exact: false }).fill("Elternzeit");
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
  });

  test("currentStatus=apprentice requires a company name and has no apprenticeship-document upload", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Auszubildende/r" });
    await expect(page.getByLabel("Name des Ausbildungsbetriebs", { exact: false })).toBeVisible();
    // No certificate/document upload block for apprentice — there is no
    // such requirement in the active catalog.
    await expect(page.getByLabel(/auswählen/)).toHaveCount(0);

    await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
    await answerT2DefaultQuestions(page);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page.getByText("Bitte geben Sie den Namen des Ausbildungsbetriebs ein.")).toBeVisible();

    await page.getByLabel("Name des Ausbildungsbetriebs", { exact: false }).fill("Acme GmbH");
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
  });

  test("currentStatus=school_student shows the Schulbescheinigung upload immediately, marked Erforderlich, without saving first", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Schüler/in" });

    // Ticket 5.13.1: the certificate card appears the instant the
    // status is selected — no "Speichern und weiter" click happened
    // yet — and it's classified Erforderlich, not Optional. UX
    // refinement ticket, Change 4: the actual upload control is now
    // behind an explicit Jetzt/Später choice gate; "Jetzt hochladen"
    // reveals it. Employment never shows more than one certificate
    // card at a time, so an unscoped page-level text check is
    // unambiguous here.
    await expect(page.getByRole("heading", { name: "Schulbescheinigung" })).toBeVisible();
    await expect(page.getByText("Erforderlich", { exact: true })).toBeVisible();
    await expect(page.getByText("Optional", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Jetzt hochladen" })).toBeVisible();

    await page.getByRole("button", { name: "Jetzt hochladen" }).click();
    await expect(page.getByLabel("Schulbescheinigung auswählen", { exact: false })).toBeVisible();

    // Missing the certificate must still never block saving/advancing.
    await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
    await answerT2DefaultQuestions(page);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
  });

  test("currentStatus=university_student shows the Immatrikulationsbescheinigung upload immediately, marked Erforderlich, without saving first", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Student/in" });

    await expect(page.getByRole("heading", { name: "Immatrikulationsbescheinigung" })).toBeVisible();
    await expect(page.getByText("Erforderlich", { exact: true })).toBeVisible();
    await expect(page.getByText("Optional", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Jetzt hochladen" })).toBeVisible();

    await page.getByRole("button", { name: "Jetzt hochladen" }).click();
    await expect(
      page.getByLabel("Immatrikulationsbescheinigung auswählen", { exact: false }),
    ).toBeVisible();

    await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
    await answerT2DefaultQuestions(page);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));
  });

  test("obsolete fields (preferred employment type, weekly hours, employment priority) never render", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(page.getByLabel(/Art der Beschäftigung/i)).toHaveCount(0);
    await expect(page.getByLabel(/Wochenstunden/i)).toHaveCount(0);
    await expect(page.getByLabel(/Haupt- oder Nebenbeschäftigung/i)).toHaveCount(0);
  });

  test("switching statuses clears hidden stale values", async ({ page, context, baseURL, serviceClient, tracker }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Auszubildende/r" });
    await page.getByLabel("Name des Ausbildungsbetriebs", { exact: false }).fill("Acme GmbH");

    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Hauptbeschäftigung" });
    await expect(page.getByLabel("Name des Ausbildungsbetriebs", { exact: false })).toHaveCount(0);

    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Auszubildende/r" });
    await expect(page.getByLabel("Name des Ausbildungsbetriebs", { exact: false })).toHaveValue("");
  });

  test("switching away and back to a student status preserves the uploaded certificate without duplication", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedToEmployment(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Schüler/in" });
    await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
    await answerT2DefaultQuestions(page);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByRole("button", { name: "Jetzt hochladen" }).click();
    await uploadInputFor(page, "Schulbescheinigung").setInputFiles({
      name: "e2e-school-certificate.png",
      mimeType: "image/png",
      buffer: Buffer.from(TINY_PNG_BASE64, "base64"),
    });
    await expect(page.getByText("e2e-school-certificate.png")).toBeVisible({ timeout: 15_000 });

    // Switch away and save.
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Arbeitssuchend" });
    await page.getByLabel(/bereits beschäftigt oder üben Sie eine weitere Nebenbeschäftigung/).selectOption({ label: "Nein" });
    await answerT2DefaultQuestions(page);
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    // Switch back and save again.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Schüler/in" });
    await page.getByRole("button", { name: "Speichern und weiter" }).click();
    await expect(page).toHaveURL(new RegExp(`/onboarding/${applicant.resumeTokenId}/bank-tax$`));

    // Exactly one certificate row — no duplication, nothing lost.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
    await expect(page.getByText("e2e-school-certificate.png")).toHaveCount(1);
  });
});
