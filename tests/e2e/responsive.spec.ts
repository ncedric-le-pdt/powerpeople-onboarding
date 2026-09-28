import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmployment,
  saveValidBankDetails,
  saveValidAdditionalInfo,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";

// Ticket 5.12.5 section 13: 375/768/1280px coverage for the flows most
// likely to break under a narrow viewport (conditional-field forms,
// file uploads, dense review content) — not the entire journey
// repeated at every width, per the ticket's own instruction.
const VIEWPORTS = [
  { name: "375px (mobile)", width: 375, height: 812 },
  { name: "768px (tablet)", width: 768, height: 1024 },
  { name: "1280px (desktop)", width: 1280, height: 800 },
];

async function expectNoHorizontalOverflow(page: import("@playwright/test").Page) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return doc.scrollWidth - window.innerWidth;
  });
  // A few pixels of tolerance for scrollbar-width rendering quirks —
  // anything beyond that is a genuine horizontal-overflow regression.
  expect(overflow).toBeLessThanOrEqual(2);
}

test.describe("Responsive coverage", () => {
  for (const viewport of VIEWPORTS) {
    test.describe(viewport.name, () => {
      test.use({ viewport: { width: viewport.width, height: viewport.height } });

      test("start/recovery mode switch remains usable", async ({ page }) => {
        await page.goto("/start");
        await expectNoHorizontalOverflow(page);
        await expect(
          page.getByRole("heading", { level: 1, name: "Onboarding starten" }),
        ).toBeVisible();
        await expect(page.getByLabel("E-Mail-Adresse")).toBeVisible();
        await expect(page.getByLabel("Telefonnummer")).toBeVisible();
        await expect(page.getByRole("button", { name: "Weiter" })).toBeVisible();

        await page
          .getByRole("button", { name: "Sie haben bereits begonnen? Vorgang fortsetzen" })
          .click();
        await expectNoHorizontalOverflow(page);
        await expect(
          page.getByRole("heading", { level: 1, name: "Vorgang fortsetzen" }),
        ).toBeVisible();
        await expect(page.getByLabel("E-Mail-Adresse")).toBeVisible();
        await expect(page.getByRole("button", { name: "Link anfordern" })).toBeVisible();
      });

      test("Employment's conditional fields remain usable", async ({
        page,
        context,
        baseURL,
        serviceClient,
        tracker,
      }) => {
        const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
        tracker.track(applicant.applicantId);
        expectRpcSuccess(
          await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }),
        );
        expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));

        await page.goto(`/onboarding/${applicant.resumeTokenId}/employment`);
        await expectNoHorizontalOverflow(page);
        await expect(page.getByLabel("Aktueller Status", { exact: false })).toBeVisible();

        await page.getByLabel("Aktueller Status", { exact: false }).selectOption({ label: "Sonstiges" });
        await expectNoHorizontalOverflow(page);
        const otherStatusInput = page.getByLabel("Sonstiger Status", { exact: false });
        await expect(otherStatusInput).toBeVisible();
        // Conditional field is genuinely usable, not just visually
        // present — it must accept keyboard input.
        await otherStatusInput.fill("Elternzeit");
        await expect(otherStatusInput).toHaveValue("Elternzeit");

        // The primary navigation (step list on wider viewports, the
        // compact progress summary on narrow ones) stays visible.
        await expect(page.getByText("Schritt 4 von 8")).toBeVisible();
        await expect(page.getByRole("button", { name: "Speichern und weiter" })).toBeVisible();
      });

      test("Documents remains usable, with an accessible upload control", async ({
        page,
        context,
        baseURL,
        serviceClient,
        tracker,
      }) => {
        const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
        tracker.track(applicant.applicantId);
        expectRpcSuccess(
          await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }),
        );
        expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
        expectRpcSuccess(
          await saveValidEmployment(serviceClient, applicant.applicantId, { desiredStartDate: "2027-01-01" }),
        );
        expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
        expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId));
        expectRpcSuccess(
          await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }),
        );

        await page.goto(`/onboarding/${applicant.resumeTokenId}/documents`);
        await expectNoHorizontalOverflow(page);
        await expect(page.getByRole("heading", { name: "Infektionsschutzbelehrung" })).toBeVisible();
        await page.getByRole("button", { name: "Jetzt hochladen" }).click();
        const uploadInput = page.getByLabel("Infektionsschutzbelehrung auswählen", { exact: false });
        await expect(uploadInput).toBeAttached();
        await uploadInput.setInputFiles({
          name: "e2e-responsive.png",
          mimeType: "image/png",
          buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
          ),
        });
        await expect(page.getByText("e2e-responsive.png")).toBeVisible({ timeout: 15_000 });
        await expectNoHorizontalOverflow(page);
      });

      test("Review remains usable, with no overlapping sections", async ({
        page,
        context,
        baseURL,
        serviceClient,
        tracker,
      }) => {
        const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
        tracker.track(applicant.applicantId);
        expectRpcSuccess(
          await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Deutschland" }),
        );
        expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
        expectRpcSuccess(
          await saveValidEmployment(serviceClient, applicant.applicantId, { desiredStartDate: "2027-01-01" }),
        );
        expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
        expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId));

        await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
        await expectNoHorizontalOverflow(page);

        const personalSection = page.getByRole("heading", { name: "Persönliche Angaben" });
        const addressSection = page.getByRole("heading", { name: "Adresse und Kontakt" });
        await expect(personalSection).toBeVisible();
        await expect(addressSection).toBeVisible();

        // Cards don't overlap: the address heading's top must be at or
        // below the personal-data heading's bottom.
        const personalBox = await personalSection.boundingBox();
        const addressBox = await addressSection.boundingBox();
        expect(personalBox).not.toBeNull();
        expect(addressBox).not.toBeNull();
        expect(addressBox!.y).toBeGreaterThanOrEqual(personalBox!.y + personalBox!.height - 2);

        await expect(page.getByRole("button", { name: "Angaben verbindlich absenden" })).toBeVisible();
      });
    });
  }
});
