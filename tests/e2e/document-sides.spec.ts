import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { replaceInputInItem, uploadInputFor } from "../helpers/e2e/documents";
import {
  createSyntheticApplicant,
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmployment,
  saveValidBankDetails,
  saveValidAdditionalInfo,
} from "../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../helpers/storage";
import { expectRpcSuccess } from "../helpers/rpc";

// The Aufenthaltstitel takes up to two files (no mandatory Vorderseite /
// Rückseite), through the real browser (applicant side) and the Office detail
// page (staff side). Files uploaded while side labels existed keep their label.
// Fixtures for the Office half go through the real RPCs, like the other Office specs.

const OFFICE_EMAIL = process.env.TEST_OFFICE_EMAIL!;
const OFFICE_PASSWORD = process.env.TEST_OFFICE_PASSWORD!;

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const png = (name: string) => ({ name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });

async function loginOffice(page: Page): Promise<void> {
  await page.goto("/office/login");
  await page.getByLabel("E-Mail-Adresse").fill(OFFICE_EMAIL);
  await page.getByLabel("Passwort").fill(OFFICE_PASSWORD);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await expect(page).toHaveURL(/\/office$/, { timeout: 15_000 });
}

async function seedPermitApplicant(
  serviceClient: Parameters<typeof saveValidPersonalData>[0],
  applicantId: string,
): Promise<void> {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Kamerun" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
  expectRpcSuccess(await saveValidEmployment(serviceClient, applicantId));
  expectRpcSuccess(await saveValidBankDetails(serviceClient, applicantId));
  expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId, { residencePermitValidUntil: "2028-01-01" }));
  expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}

test.describe("Aufenthaltstitel — up to two files", () => {
  test("one file is enough; a second can be added; then no more are offered, and each can be replaced on its own", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedPermitApplicant(serviceClient, applicant.applicantId);

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);

    // Formats and the 9 MB limit are visible before any file is chosen; no side slots exist.
    await expect(page.getByText("Erlaubt: PDF, JPG oder PNG, höchstens 9 MB.").first()).toBeVisible();
    await page.getByRole("button", { name: "Jetzt hochladen" }).first().click();
    await expect(page.getByText(/Maximal 2 Dateien/).first()).toBeVisible();
    await expect(page.getByText(/Vorderseite und Rückseite getrennt hochladen/)).toHaveCount(0);
    await expect(page.getByRole("region", { name: /Aufenthaltstitel (Vorderseite|Rückseite)/ })).toHaveCount(0);

    // ONE file: it is stored without a side, and another file can still be added.
    await uploadInputFor(page, "Aufenthaltstitel").setInputFiles(png("e2e-eins.png"));
    await expect(page.getByRole("listitem").filter({ hasText: "e2e-eins.png" })).toBeVisible({ timeout: 15_000 });
    await expect(uploadInputFor(page, "Aufenthaltstitel")).toHaveCount(1);
    const { data: one } = await serviceClient
      .from("applicant_documents")
      .select("side, status")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit");
    expect(one).toEqual([{ side: null, status: "uploaded" }]);

    // TWO files: both are ONE requirement's independent documents, and the upload control is gone.
    await uploadInputFor(page, "Aufenthaltstitel").setInputFiles(png("e2e-zwei.png"));
    await expect(page.getByRole("listitem").filter({ hasText: "e2e-zwei.png" })).toBeVisible({ timeout: 15_000 });
    await expect(uploadInputFor(page, "Aufenthaltstitel")).toHaveCount(0);
    const { data: docs } = await serviceClient
      .from("applicant_documents")
      .select("requirement_id, side, status, original_filename")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .order("original_filename");
    expect(docs).toHaveLength(2);
    expect(docs!.every((d) => d.side === null && d.status === "uploaded")).toBe(true);
    expect(new Set(docs!.map((d) => d.requirement_id)).size).toBe(1);

    // Replacing the first touches only the first.
    await replaceInputInItem(page, "Aufenthaltstitel", "e2e-eins.png").setInputFiles(png("e2e-eins-neu.png"));
    await expect(page.getByRole("listitem").filter({ hasText: "e2e-eins-neu.png" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("listitem").filter({ hasText: "e2e-zwei.png" })).toBeVisible();
    const { data: after } = await serviceClient
      .from("applicant_documents")
      .select("original_filename, status")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .order("original_filename");
    expect(after!.filter((d) => d.status === "superseded").map((d) => d.original_filename)).toEqual(["e2e-eins.png"]);
    expect(after!.filter((d) => d.status !== "superseded").map((d) => d.original_filename)).toEqual(["e2e-eins-neu.png", "e2e-zwei.png"]);
  });

  test("files uploaded with a Vorderseite / Rückseite label keep it, stay downloadable and replaceable, and the label survives a replacement", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedPermitApplicant(serviceClient, applicant.applicantId);
    const { data: req } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .single();

    const fixture = tinyPngFixture();
    for (const [side, filename] of [
      ["front", "alt-vorne.png"],
      ["back", "alt-hinten.png"],
    ] as const) {
      const prep = (
        await serviceClient.rpc("prepare_document_upload", {
          p_applicant_id: applicant.applicantId,
          p_requirement_id: req!.id,
          p_original_filename: filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: null,
          p_side: side,
        })
      ).data![0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(serviceClient, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      await serviceClient.rpc("confirm_document_upload", { p_applicant_id: applicant.applicantId, p_document_id: prep.document_id });
    }

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);

    const front = page.getByRole("listitem").filter({ hasText: "alt-vorne.png" });
    const back = page.getByRole("listitem").filter({ hasText: "alt-hinten.png" });
    await expect(front).toContainText("Vorderseite");
    await expect(back).toContainText("Rückseite");
    await expect(front.getByRole("button", { name: "Herunterladen" })).toBeVisible();
    await expect(back.getByRole("button", { name: "Herunterladen" })).toBeVisible();
    // Two files are the maximum: nothing more is offered, and no labelling controls exist.
    await expect(uploadInputFor(page, "Aufenthaltstitel")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /kennzeichnen/ })).toHaveCount(0);

    // A replacement keeps the label of the file it replaces.
    await replaceInputInItem(page, "Aufenthaltstitel", "alt-hinten.png").setInputFiles(png("neu-hinten.png"));
    await expect(page.getByRole("listitem").filter({ hasText: "neu-hinten.png" })).toContainText("Rückseite", { timeout: 15_000 });
    const { data: after } = await serviceClient
      .from("applicant_documents")
      .select("side, status")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .order("side, status");
    expect(after!.filter((d) => d.status === "superseded").map((d) => d.side)).toEqual(["back"]);
    expect(after!.filter((d) => d.status !== "superseded").map((d) => d.side).sort()).toEqual(["back", "front"]);
  });

  test("an oversized file is refused before upload, with its size, the 9 MB limit, compression steps and the privacy warning", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedPermitApplicant(serviceClient, applicant.applicantId);
    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);
    await page.getByRole("button", { name: "Jetzt hochladen" }).first().click();

    await uploadInputFor(page, "Aufenthaltstitel").setInputFiles({
      name: "zu-gross.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.alloc(10 * 1024 * 1024, 0x41), // 10 MB: below the old limit, above the new one
    });

    const alert = page.getByRole("alert").filter({ hasText: "zu groß" });
    await expect(alert).toContainText("Ihre Datei hat 10 MB");
    await expect(alert).toContainText("höchstens 9 MB (9.437.184 Bytes)");
    await expect(page.getByText("So machen Sie die Datei kleiner:")).toBeVisible();
    await expect(page.getByText(/nicht auf unbekannte Online-Seiten/)).toBeVisible();
    const { count } = await serviceClient
      .from("applicant_documents")
      .select("id", { count: "exact", head: true })
      .eq("applicant_id", applicant.applicantId);
    expect(count).toBe(0);
  });

  async function seedOfficePermitApplicant(
    serviceClient: Parameters<typeof saveValidPersonalData>[0],
    tracker: { track: (id: string) => void; trackStoragePath: (path: string) => void },
    files: { filename: string; side?: "front" | "back" }[],
  ): Promise<string> {
    const marker = `e2eside${randomUUID().slice(0, 8)}`;
    const { applicantId } = await createSyntheticApplicant(serviceClient, { email: `${marker}@example.invalid` });
    tracker.track(applicantId);
    await saveValidPersonalData(serviceClient, applicantId, { firstName: `${marker}Anna`, lastName: "Muster", nationality: "Kamerun" });
    await saveValidEmployment(serviceClient, applicantId, {});
    await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId });
    const { data: req } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "residence_permit")
      .single();

    const fixture = tinyPngFixture();
    for (const file of files) {
      const prep = (
        await serviceClient.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: req!.id,
          p_original_filename: file.filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: null,
          ...(file.side ? { p_side: file.side } : {}),
        })
      ).data![0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(serviceClient, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      await serviceClient.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });
    }
    return applicantId;
  }

  test("Office reviews each of two files on its own; a verified file is never held back by an unreviewed second file", async ({
    page,
    serviceClient,
    tracker,
  }) => {
    const applicantId = await seedOfficePermitApplicant(serviceClient, tracker, [{ filename: "eins.png" }, { filename: "zwei.png" }]);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    // Two unlabeled files: two rows of the same requirement, each with its own review control.
    const rows = page.getByRole("row", { name: /Aufenthaltstitel/ });
    await expect(rows).toHaveCount(2);
    const [first, second] = [rows.nth(0), rows.nth(1)];

    await first.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(first).toContainText("Geprüft");
    // The other file is untouched and still reviewable.
    await expect(second).toContainText("Hochgeladen");
    await expect(second.getByRole("button", { name: "Als geprüft markieren" })).toBeVisible();

    // The verified file waits for nothing: the old "transferred only as one PDF once both are verified" notice is gone, neither now nor after both are verified.
    await expect(page.getByText(/erst als ein PDF an zvoove übertragen/)).toHaveCount(0);
    await second.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(second).toContainText("Geprüft");
    await expect(page.getByText(/erst als ein PDF an zvoove übertragen/)).toHaveCount(0);

    // Verification is stored per file.
    const { data: docs } = await serviceClient
      .from("applicant_documents")
      .select("original_filename, status")
      .eq("applicant_id", applicantId)
      .eq("document_type", "residence_permit")
      .order("original_filename");
    expect(docs).toEqual([
      { original_filename: "eins.png", status: "verified" },
      { original_filename: "zwei.png", status: "verified" },
    ]);
  });

  test("historical Vorseite / Rückseite files still appear as their own rows, with their staff labels", async ({ page, serviceClient, tracker }) => {
    const applicantId = await seedOfficePermitApplicant(serviceClient, tracker, [
      { filename: "vorne.png", side: "front" },
      { filename: "hinten.png", side: "back" },
    ]);

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const front = page.getByRole("row", { name: /Aufenthaltstitel – Vorseite/ });
    const back = page.getByRole("row", { name: /Aufenthaltstitel – Rückseite/ });
    await expect(front).toBeVisible();
    await expect(back).toBeVisible();

    // Reviewing the Vorseite alone: the Rückseite stays reviewable and nothing is held back.
    await front.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(front).toContainText("Geprüft");
    await expect(back).toContainText("Hochgeladen");
    await expect(back.getByRole("button", { name: "Als geprüft markieren" })).toBeVisible();
    await expect(page.getByText(/erst als ein PDF an zvoove übertragen/)).toHaveCount(0);

    await back.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(back).toContainText("Geprüft");
    await expect(page.getByText(/erst als ein PDF an zvoove übertragen/)).toHaveCount(0);
  });
});
