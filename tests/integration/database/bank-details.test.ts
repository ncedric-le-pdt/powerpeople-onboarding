import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidBankDetails,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("update_bank_details", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  async function freshApplicant() {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  test("saves account holder and IBAN", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidBankDetails(client, applicantId, {
        accountHolder: "Erika Mustermann",
        iban: "GB29NWBK60161331926819",
      }),
    );
    const { data } = await client
      .from("applicant_profiles")
      .select("account_holder, iban")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.account_holder).toBe("Erika Mustermann");
    expect(data?.iban).toBe("GB29NWBK60161331926819");
  });

  test("Tax ID can be null", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { taxId: null }));
    const { data } = await client
      .from("applicant_profiles")
      .select("tax_id")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.tax_id).toBeNull();
  });

  test("Tax ID can be a valid value", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { taxId: "86095742719" }));
    const { data } = await client
      .from("applicant_profiles")
      .select("tax_id")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.tax_id).toBe("86095742719");
  });

  test("clearing an existing Tax ID back to null succeeds", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { taxId: "86095742719" }));
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { taxId: null }));
    const { data } = await client
      .from("applicant_profiles")
      .select("tax_id")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.tax_id).toBeNull();
  });

  // Ticket P1-A2 — optional Sozialversicherungsnummer.
  async function loadSocialSecurityNumber(applicantId: string) {
    const { data, error } = await client
      .from("applicant_profiles")
      .select("social_security_number")
      .eq("applicant_id", applicantId)
      .single();
    expect(error).toBeNull();
    return data?.social_security_number;
  }

  test("a fresh applicant's social_security_number is NULL (no default, no backfill)", async () => {
    const applicantId = await freshApplicant();
    expect(await loadSocialSecurityNumber(applicantId)).toBeNull();
  });

  test("social_security_number can be null", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { socialSecurityNumber: null }));
    expect(await loadSocialSecurityNumber(applicantId)).toBeNull();
  });

  test("a valid social_security_number persists exactly as given (already normalized by the schema)", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidBankDetails(client, applicantId, { socialSecurityNumber: "65170839J003" }),
    );
    expect(await loadSocialSecurityNumber(applicantId)).toBe("65170839J003");
  });

  test("clearing an existing social_security_number back to null succeeds", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidBankDetails(client, applicantId, { socialSecurityNumber: "65170839J003" }),
    );
    expectRpcSuccess(await saveValidBankDetails(client, applicantId, { socialSecurityNumber: null }));
    expect(await loadSocialSecurityNumber(applicantId)).toBeNull();
  });

  test("social_security_number is saved independently of tax_id", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidBankDetails(client, applicantId, {
        taxId: "86095742719",
        socialSecurityNumber: "65170839J003",
      }),
    );
    const { data } = await client
      .from("applicant_profiles")
      .select("tax_id, social_security_number")
      .eq("applicant_id", applicantId)
      .single();
    expect(data).toEqual({ tax_id: "86095742719", social_security_number: "65170839J003" });
  });

  test("a submitted applicant cannot write social_security_number (P0003) and the stored value is unchanged", async () => {
    const applicantId = await freshApplicant();
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "test-v1",
      }),
    );
    const result = await saveValidBankDetails(client, applicantId, { socialSecurityNumber: "65170839J003" });
    expectRpcError(result, "P0003");
    expect(await loadSocialSecurityNumber(applicantId)).toBeNull();
  });

  test("duplicate IBAN across two applicants is allowed at the DB layer (schema validates format, not uniqueness)", async () => {
    const first = await freshApplicant();
    const second = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, first, { iban: "DE89370400440532013000" }));
    const result = await saveValidBankDetails(client, second, { iban: "DE89370400440532013000" });
    expectRpcSuccess(result);
  });

  test("duplicate Tax ID across two applicants is allowed at the DB layer", async () => {
    const first = await freshApplicant();
    const second = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, first, { taxId: "86095742719" }));
    const result = await saveValidBankDetails(client, second, { taxId: "86095742719" });
    expectRpcSuccess(result);
  });

  test("the RPC validates the IBAN since BANK-01 — a garbage IBAN is refused (P0004), no longer accepted", async () => {
    // Deliberately inverted from the original Ticket 5.4 behavior, which
    // left all IBAN validation to the application Zod schema. BANK-01
    // (20261023090000_bank_details_validation.sql) makes the database the
    // authority too; the full matrix lives in bank-details-validation.test.ts.
    const applicantId = await freshApplicant();
    const result = await saveValidBankDetails(client, applicantId, { iban: "not-a-real-iban-at-all" });
    expect(expectRpcError(result, "P0004").hint).toBe("iban:invalid");
  });

  test("current_step advances monotonically to at least 5", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidBankDetails(client, applicantId));
    const { data } = await client.from("applicants").select("current_step").eq("id", applicantId).single();
    expect(data?.current_step).toBeGreaterThanOrEqual(5);
  });

  test("submitted applicant is rejected with the edit-lock error (P0003)", async () => {
    const applicantId = await freshApplicant();
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "test-v1",
      }),
    );
    const result = await saveValidBankDetails(client, applicantId, { accountHolder: "Should Not Save" });
    expectRpcError(result, "P0003");
  });

  test("missing applicant returns P0002", async () => {
    const result = await saveValidBankDetails(client, "00000000-0000-0000-0000-000000000000");
    expectRpcError(result, "P0002");
  });

  test("anon cannot execute update_bank_details", async () => {
    const applicantId = await freshApplicant();
    const anon = createTestAnonClient();
    const result = await saveValidBankDetails(anon, applicantId);
    expectPermissionDenied(result);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("bank-details RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
