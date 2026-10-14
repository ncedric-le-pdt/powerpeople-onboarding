import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import { replaceSideInputFor, uploadSideInputFor } from "../helpers/e2e/documents";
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

// Front / back uploads of the Aufenthaltstitel, through the real browser
// (applicant side) and the Office detail page (staff side). Fixtures for
// the Office half go through the real RPCs, like the other Office specs.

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

test.describe("Aufenthaltstitel — Vorderseite / Rückseite", () => {
  test("applicant uploads both sides separately, replaces one independently, and sees the file-size guidance", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidEmployment(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId, { residencePermitValidUntil: "2028-01-01" }));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }));

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);

    // Formats and the limit are visible before any file is chosen.
    await expect(page.getByText("Erlaubt: PDF, JPG oder PNG, höchstens 10 MB.").first()).toBeVisible();

    await page.getByRole("button", { name: "Jetzt hochladen" }).first().click();
    await expect(page.getByText(/Vorderseite und Rückseite getrennt hochladen/).first()).toBeVisible();

    // Front, then back — each into its own labeled section.
    await uploadSideInputFor(page, "Aufenthaltstitel", "Vorderseite").setInputFiles(png("e2e-vorne.png"));
    await expect(page.getByRole("region", { name: "Aufenthaltstitel Vorderseite" }).getByText("e2e-vorne.png")).toBeVisible({ timeout: 15_000 });
    await uploadSideInputFor(page, "Aufenthaltstitel", "Rückseite").setInputFiles(png("e2e-hinten.png"));
    await expect(page.getByRole("region", { name: "Aufenthaltstitel Rückseite" }).getByText("e2e-hinten.png")).toBeVisible({ timeout: 15_000 });

    // Both are stored as ONE requirement's two independent documents.
    const { data: docs } = await serviceClient
      .from("applicant_documents")
      .select("requirement_id, side, status, original_filename")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .order("side");
    expect(docs).toHaveLength(2);
    expect(docs!.map((d) => d.side)).toEqual(["back", "front"]);
    expect(new Set(docs!.map((d) => d.requirement_id)).size).toBe(1);

    // Replacing the front touches only the front.
    await replaceSideInputFor(page, "Aufenthaltstitel", "Vorderseite").setInputFiles(png("e2e-vorne-neu.png"));
    await expect(page.getByRole("region", { name: "Aufenthaltstitel Vorderseite" }).getByText("e2e-vorne-neu.png")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("region", { name: "Aufenthaltstitel Rückseite" }).getByText("e2e-hinten.png")).toBeVisible();
    const { data: after } = await serviceClient
      .from("applicant_documents")
      .select("side, status")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .order("side, status");
    expect(after!.filter((d) => d.status === "superseded").map((d) => d.side)).toEqual(["front"]);
    expect(after!.filter((d) => d.status !== "superseded").map((d) => d.side).sort()).toEqual(["back", "front"]);
  });

  test("an older unlabeled file can be labeled, and the missing side can still be uploaded (never more than two files)", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidEmployment(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId, { residencePermitValidUntil: "2028-01-01" }));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }));
    const { data: req } = await serviceClient
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .single();
    // An upload made before sides existed: no side.
    const fixture = tinyPngFixture();
    const prep = (
      await serviceClient.rpc("prepare_document_upload", {
        p_applicant_id: applicant.applicantId,
        p_requirement_id: req!.id,
        p_original_filename: "alt.png",
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      })
    ).data![0] as { document_id: string; storage_path: string };
    await uploadTinyFixture(serviceClient, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    await serviceClient.rpc("confirm_document_upload", { p_applicant_id: applicant.applicantId, p_document_id: prep.document_id });

    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);
    await page.getByRole("button", { name: "Jetzt hochladen" }).first().click();

    const legacy = page.getByRole("region", { name: "Aufenthaltstitel ohne Seitenangabe" });
    await expect(legacy.getByText("alt.png")).toBeVisible();
    await expect(page.getByText(/nur noch Platz für eine weitere Datei/)).toBeVisible();

    await legacy.getByRole("button", { name: "Als Vorderseite kennzeichnen" }).click();
    await expect(page.getByRole("region", { name: "Aufenthaltstitel Vorderseite" }).getByText("alt.png")).toBeVisible({ timeout: 15_000 });

    // The remaining slot takes the back; then nothing more is offered.
    await uploadSideInputFor(page, "Aufenthaltstitel", "Rückseite").setInputFiles(png("e2e-hinten.png"));
    await expect(page.getByRole("region", { name: "Aufenthaltstitel Rückseite" }).getByText("e2e-hinten.png")).toBeVisible({ timeout: 15_000 });
    const { data: docs } = await serviceClient
      .from("applicant_documents")
      .select("side, status")
      .eq("applicant_id", applicant.applicantId)
      .eq("document_type", "residence_permit")
      .order("side");
    expect(docs!.map((d) => d.side)).toEqual(["back", "front"]);
    expect(docs!.every((d) => d.status === "uploaded")).toBe(true);
  });

  test("an oversized file is refused before upload, with its size, the limit, compression steps and the privacy warning", async ({
    page,
    context,
    baseURL,
    serviceClient,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    expectRpcSuccess(await saveValidPersonalData(serviceClient, applicant.applicantId, { nationality: "Kamerun" }));
    expectRpcSuccess(await saveValidAddress(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidEmployment(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidBankDetails(serviceClient, applicant.applicantId));
    expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicant.applicantId, { residencePermitValidUntil: "2028-01-01" }));
    expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicant.applicantId }));
    await page.goto(`/onboarding/${applicant.resumeTokenId}/additional-info`);
    await page.getByRole("button", { name: "Jetzt hochladen" }).first().click();

    await uploadSideInputFor(page, "Aufenthaltstitel", "Vorderseite").setInputFiles({
      name: "zu-gross.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.alloc(11 * 1024 * 1024, 0x41), // 11 MB
    });

    const alert = page.getByRole("alert").filter({ hasText: "zu groß" });
    await expect(alert).toContainText("Ihre Datei hat 11 MB");
    await expect(alert).toContainText("höchstens 10 MB (10.485.760 Bytes)");
    await expect(page.getByText("So machen Sie die Datei kleiner:")).toBeVisible();
    await expect(page.getByText(/nicht auf unbekannte Online-Seiten/)).toBeVisible();
    const { count } = await serviceClient
      .from("applicant_documents")
      .select("id", { count: "exact", head: true })
      .eq("applicant_id", applicant.applicantId);
    expect(count).toBe(0);
  });

  test("Office sees Vorseite / Rückseite as separate rows and reviews each on its own; the pair waits for both", async ({ page, serviceClient, tracker }) => {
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
    for (const [side, filename] of [
      ["front", "vorne.png"],
      ["back", "hinten.png"],
    ] as const) {
      const prep = (
        await serviceClient.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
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
      await serviceClient.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });
    }

    await loginOffice(page);
    await page.goto(`/office/applicants/${applicantId}`);

    const front = page.getByRole("row", { name: /Aufenthaltstitel – Vorseite/ });
    const back = page.getByRole("row", { name: /Aufenthaltstitel – Rückseite/ });
    await expect(front).toBeVisible();
    await expect(back).toBeVisible();

    await front.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(front).toContainText("Geprüft");
    // The back is untouched and still reviewable.
    await expect(back).toContainText("Hochgeladen");
    await expect(back.getByRole("button", { name: "Als geprüft markieren" })).toBeVisible();

    // One verified side is held back until its partner is verified too: the
    // two sides go to Zvoove as ONE PDF, never one side alone.
    const notice = page.getByTestId("pair-hold-notice");
    await expect(notice).toContainText("Aufenthaltstitel wird erst als ein PDF an zvoove übertragen");
    await expect(notice).toContainText("Rückseite ist noch nicht geprüft");

    await back.getByRole("button", { name: "Als geprüft markieren" }).click();
    await expect(back).toContainText("Geprüft");
    await expect(notice).toHaveCount(0);
  });
});
