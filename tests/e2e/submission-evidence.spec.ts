import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/e2e/fixtures";
import { createAndLoginApplicant } from "../helpers/e2e/applicant";
import {
  saveValidPersonalData,
  saveValidAddress,
  saveValidEmploymentV2,
  saveValidBankDetails,
  saveValidAdditionalInfo,
} from "../helpers/applicant-fixtures";
import { expectRpcSuccess } from "../helpers/rpc";
import { CURRENT_FORM_CATALOG, ONBOARDING_FORM_VERSION } from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";

// EIN-01C: a real browser submission records the immutable evidence with the catalog the page
// showed, the confirmations' wording, the submitting session and the bank facts - and the Review
// page shows the bank before the applicant submits.

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const COMMERZBANK_IBAN = "DE89370400440532013000";
const FOREIGN_IBAN = "GB29NWBK60161331926819";

async function seedProfile(
  serviceClient: Parameters<typeof saveValidPersonalData>[0],
  applicantId: string,
  bank: () => PromiseLike<{ error: unknown }> | Promise<unknown>,
) {
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(serviceClient, applicantId));
  expectRpcSuccess(await saveValidEmploymentV2(serviceClient, applicantId, { desiredStartDate: "2027-01-01" }));
  expectRpcSuccess((await bank()) as never);
  expectRpcSuccess(await saveValidAdditionalInfo(serviceClient, applicantId));
  expectRpcSuccess(await serviceClient.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}

async function submitThroughReview(page: Page, resumeTokenId: string) {
  await page.goto(`/onboarding/${resumeTokenId}/review`);
  for (const declaration of CURRENT_FORM_CATALOG.declarations.filter((d) => d.presented_when === "always")) {
    // The checkbox label is the catalog wording, word for word.
    await page.getByRole("checkbox", { name: declaration.wording_plain }).check();
  }
  await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
  await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible({
    timeout: 15_000,
  });
}

const fieldOf = (snapshot: Json, id: string): Json =>
  snapshot.sections.flatMap((section: Json) => section.fields).find((field: Json) => field.id === id);

test.describe("Submission evidence (EIN-01C)", () => {
  test("a draft saved before BANK-02: the Review page shows the bank, the evidence records it as derived at submission", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    // IBAN saved without any identification, exactly like a draft from before BANK-02.
    await seedProfile(serviceClient, applicant.applicantId, () =>
      saveValidBankDetails(serviceClient, applicant.applicantId, { iban: COMMERZBANK_IBAN }),
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("Bank", { exact: true })).toBeVisible();
    await expect(page.getByText("BIC", { exact: true })).toBeVisible();

    await submitThroughReview(page, applicant.resumeTokenId);

    const { rows } = await dbPool.query(
      "select form_version, evidence_level, snapshot, snapshot_sha256 from public.applicant_submissions where applicant_id = $1",
      [applicant.applicantId],
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.form_version).toBe(ONBOARDING_FORM_VERSION);
    expect(row.evidence_level).toBe("confirmed");
    expect(row.snapshot.catalog_sha256).toBe(catalogSha256(CURRENT_FORM_CATALOG));
    expect(row.snapshot.capture.catalog_confirmed_by_caller).toBe(true);

    // The three confirmations: exactly the catalog wording, answered as the applicant did.
    const byId = Object.fromEntries(row.snapshot.declarations.map((d: Json) => [d.id, d]));
    for (const declaration of CURRENT_FORM_CATALOG.declarations) {
      expect(byId[declaration.id].wording_plain).toBe(declaration.wording_plain);
    }
    expect(byId["declaration.information_correct"]).toMatchObject({ status: "confirmed", answer: true });
    expect(byId["declaration.privacy_notice"]).toMatchObject({ status: "confirmed", answer: true, group_heading: "Datenschutz" });
    expect(byId["declaration.document_authenticity"]).toMatchObject({ status: "not_presented", answer: null });

    // The bank facts: derived at submission, never claimed as shown in the bank step; the name the
    // Review page displayed is the name recorded.
    const bankName = fieldOf(row.snapshot, "bank.bank_name").value as string;
    expect(bankName).toMatch(/\S/);
    expect(fieldOf(row.snapshot, "bank.lookup_status").value).toBe("identified");
    expect(fieldOf(row.snapshot, "bank.identification_origin").value).toBe("derived_at_submission");

    // The submitting session is the one that was just used.
    expect(row.snapshot.access.submission_session).toMatchObject({ status: "recorded", method: "self_start", basis: "inferred_shape" });
    expect(row.snapshot.network).toEqual({ status: "not_collected", reason: "policy_pending" });
  });

  test("a bank identification stored by the bank step is shown on Review and recorded as stored (origin applicant_step)", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedProfile(serviceClient, applicant.applicantId, () =>
      serviceClient.rpc("update_bank_details", {
        p_applicant_id: applicant.applicantId,
        p_account_holder: "Max Mustermann",
        p_iban: COMMERZBANK_IBAN,
        p_tax_id: null,
        p_tax_id_provided_to_other_employer: false,
        p_social_security_number: null,
        p_bank_code: "37040044",
        p_bank_name: "E2E Gespeicherte Bank",
        p_bic: "TESTDEFFXXX",
        p_bank_lookup_status: "identified",
        p_bank_directory_version: "2026-09-07",
      }),
    );

    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    // What was stored when the bank step was saved is what Review shows (not a fresh lookup).
    await expect(page.getByText("E2E Gespeicherte Bank")).toBeVisible();
    await expect(page.getByText("TESTDEFFXXX")).toBeVisible();

    await submitThroughReview(page, applicant.resumeTokenId);

    const { rows } = await dbPool.query("select snapshot from public.applicant_submissions where applicant_id = $1", [applicant.applicantId]);
    const snapshot = rows[0].snapshot;
    expect(fieldOf(snapshot, "bank.bank_name").value).toBe("E2E Gespeicherte Bank");
    expect(fieldOf(snapshot, "bank.bic").value).toBe("TESTDEFFXXX");
    expect(fieldOf(snapshot, "bank.directory_version").value).toBe("2026-09-07");
    expect(fieldOf(snapshot, "bank.identification_origin").value).toBe("applicant_step");
  });

  test("bank information changed after the page was rendered: the stale page is refused, the reloaded page shows the new bank, and only then is it recorded", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    const saveBank = (iban: string, bankName: string) =>
      serviceClient.rpc("update_bank_details", {
        p_applicant_id: applicant.applicantId,
        p_account_holder: "Max Mustermann",
        p_iban: iban,
        p_tax_id: null,
        p_tax_id_provided_to_other_employer: false,
        p_social_security_number: null,
        p_bank_code: iban.slice(4, 12),
        p_bank_name: bankName,
        p_bic: "TESTDEFFXXX",
        p_bank_lookup_status: "identified",
        p_bank_directory_version: "2026-09-07",
      });
    await seedProfile(serviceClient, applicant.applicantId, () => saveBank(COMMERZBANK_IBAN, "E2E Alte Bank"));

    // The applicant opens the Review page and confirms ...
    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByText("E2E Alte Bank")).toBeVisible();
    await page.getByRole("checkbox", { name: CURRENT_FORM_CATALOG.declarations[0].wording_plain }).check();
    await page.getByRole("checkbox", { name: CURRENT_FORM_CATALOG.declarations[2].wording_plain }).check();

    // ... while the IBAN is corrected in another tab.
    expectRpcSuccess((await saveBank("DE02120300000000202051", "E2E Neue Bank")) as never);

    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(page.getByText(/Ihre Bankangaben haben sich seit dem Laden dieser Seite geändert/)).toBeVisible({
      timeout: 15_000,
    });
    // Nothing was recorded for the stale confirmation ...
    const { rows: none } = await dbPool.query("select 1 from public.applicant_submissions where applicant_id = $1", [applicant.applicantId]);
    expect(none).toHaveLength(0);
    // ... and the reloaded page now shows what is actually stored.
    await expect(page.getByText("E2E Neue Bank")).toBeVisible();
    await expect(page.getByText("E2E Alte Bank")).toHaveCount(0);

    await page.getByRole("button", { name: "Angaben verbindlich absenden" }).click();
    await expect(page.getByText("Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.")).toBeVisible({ timeout: 15_000 });
    const { rows } = await dbPool.query("select snapshot from public.applicant_submissions where applicant_id = $1", [applicant.applicantId]);
    expect(fieldOf(rows[0].snapshot, "bank.iban").value).toBe("DE02120300000000202051");
    expect(fieldOf(rows[0].snapshot, "bank.bank_name").value).toBe("E2E Neue Bank");
  });

  test("a foreign IBAN is recorded as 'not applicable' - no bank is invented - and the submission succeeds", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedProfile(serviceClient, applicant.applicantId, () =>
      saveValidBankDetails(serviceClient, applicant.applicantId, { iban: FOREIGN_IBAN }),
    );

    await submitThroughReview(page, applicant.resumeTokenId);

    const { rows } = await dbPool.query("select snapshot from public.applicant_submissions where applicant_id = $1", [applicant.applicantId]);
    const snapshot = rows[0].snapshot;
    expect(fieldOf(snapshot, "bank.lookup_status")).toMatchObject({ value: "not_applicable" });
    for (const id of ["bank.bank_code", "bank.bank_name", "bank.bic"]) {
      expect(fieldOf(snapshot, id).status).toBe("not_applicable");
    }
  });

  test("the evidence cannot be changed afterwards, and a second submit changes nothing", async ({
    page,
    context,
    baseURL,
    serviceClient,
    dbPool,
    tracker,
  }) => {
    const applicant = await createAndLoginApplicant(context, serviceClient, baseURL!);
    tracker.track(applicant.applicantId);
    await seedProfile(serviceClient, applicant.applicantId, () =>
      saveValidBankDetails(serviceClient, applicant.applicantId, { iban: COMMERZBANK_IBAN }),
    );
    await submitThroughReview(page, applicant.resumeTokenId);

    const { rows: first } = await dbPool.query("select id, snapshot_sha256 from public.applicant_submissions where applicant_id = $1", [applicant.applicantId]);
    expect(first).toHaveLength(1);

    await expect(
      dbPool.query("update public.applicant_submissions set evidence_level = 'confirmed' where applicant_id = $1", [applicant.applicantId]),
    ).rejects.toThrow(/immutable/);

    // The Review page of a submitted applicant offers no second submission.
    await page.goto(`/onboarding/${applicant.resumeTokenId}/review`);
    await expect(page.getByRole("button", { name: "Angaben verbindlich absenden" })).toHaveCount(0);

    const { rows: second } = await dbPool.query("select id, snapshot_sha256 from public.applicant_submissions where applicant_id = $1", [applicant.applicantId]);
    expect(second).toEqual(first);
  });
});
