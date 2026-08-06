import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAddress,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("update_address", () => {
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

  test("all current fields save correctly", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(
      await saveValidAddress(client, applicantId, {
        street: "Beispielweg",
        houseNumber: "5b",
        addressAddition: "Hinterhaus",
        postalCode: "80331",
        city: "München",
        country: "Deutschland",
        contactPhone: "+49 89 1234567",
      }),
    );

    const { data } = await client
      .from("applicant_profiles")
      .select("street, house_number, address_addition, postal_code, city, country, contact_phone")
      .eq("applicant_id", applicantId)
      .single();

    expect(data).toMatchObject({
      street: "Beispielweg",
      house_number: "5b",
      address_addition: "Hinterhaus",
      postal_code: "80331",
      city: "München",
      country: "Deutschland",
      contact_phone: "+49 89 1234567",
    });
  });

  test("optional addressAddition can be null", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidAddress(client, applicantId, { addressAddition: null }));
    const { data } = await client
      .from("applicant_profiles")
      .select("address_addition")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.address_addition).toBeNull();
  });

  test("optional addressAddition can be filled", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidAddress(client, applicantId, { addressAddition: "Apt 4" }));
    const { data } = await client
      .from("applicant_profiles")
      .select("address_addition")
      .eq("applicant_id", applicantId)
      .single();
    expect(data?.address_addition).toBe("Apt 4");
  });

  test("contact phone saves independently from the /start intake applicants.phone", async () => {
    const { applicantId } = await createSyntheticApplicant(client, { phone: "+49 151 00000001" });
    tracker.track(applicantId);

    expectRpcSuccess(await saveValidAddress(client, applicantId, { contactPhone: "+49 30 99999999" }));

    const { data: applicantRow } = await client
      .from("applicants")
      .select("phone")
      .eq("id", applicantId)
      .single();
    const { data: profileRow } = await client
      .from("applicant_profiles")
      .select("contact_phone")
      .eq("applicant_id", applicantId)
      .single();

    // The intake phone (applicants.phone) is completely untouched by
    // update_address — it has no such column in its SET list.
    expect(applicantRow?.phone).toBe("+49 151 00000001");
    expect(profileRow?.contact_phone).toBe("+49 30 99999999");
  });

  test("current_step advances monotonically to at least 3", async () => {
    const applicantId = await freshApplicant();
    expectRpcSuccess(await saveValidAddress(client, applicantId));
    const { data } = await client.from("applicants").select("current_step").eq("id", applicantId).single();
    expect(data?.current_step).toBeGreaterThanOrEqual(3);
  });

  test("submitted applicant is rejected with the edit-lock error (P0003)", async () => {
    const applicantId = await freshApplicant();
    await completeEuApplicantProfile(client, applicantId);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_required_consent_given: true,
        p_privacy_notice_version: "test-v1",
      }),
    );
    const result = await saveValidAddress(client, applicantId, { city: "Should Not Save" });
    expectRpcError(result, "P0003");
  });

  test("missing applicant returns P0002", async () => {
    const result = await saveValidAddress(client, "00000000-0000-0000-0000-000000000000");
    expectRpcError(result, "P0002");
  });

  test("anon cannot execute update_address", async () => {
    const applicantId = await freshApplicant();
    const anon = createTestAnonClient();
    const result = await saveValidAddress(anon, applicantId);
    expectPermissionDenied(result);
  });
});

// Service-loader fallback (whether the Address page's contactPhone
// field ever falls back to displaying the /start intake phone when
// contact_phone hasn't been saved yet) is not exercised here — it's a
// TypeScript-layer read/display concern in lib/applicants/profile-service.ts,
// not an RPC state transition, and isn't safely reachable through the
// RPC boundary this file tests. Deferred to component/E2E coverage per
// this ticket's own instruction.

if (!hasIsolatedTestEnvironment) {
  test.skip("address RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
