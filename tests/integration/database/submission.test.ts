import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  completeNonEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAddress,
  saveValidAdditionalInfo,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const VALID_DECLARATIONS = {
  p_information_correct: true,
  p_privacy_notice_acknowledged: true,
  p_document_authenticity_confirmed: false,
  p_privacy_notice_version: "test-v1",
};

describe.skipIf(!hasIsolatedTestEnvironment)("submit_applicant_onboarding", () => {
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

  test("complete EU applicant: submission succeeds", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });

    const result = await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectRpcSuccess(result);

    const { data } = await client.from("applicants").select("status, current_step").eq("id", applicantId).single();
    expect(data?.status).toBe("submitted");
    expect(data?.current_step).toBeGreaterThanOrEqual(8);

    const { rows } = await dbPool.query(
      "select submitted_at, completed_at from public.applicants where id = $1",
      [applicantId],
    );
    expect(rows[0].submitted_at).toBeTruthy();
    expect(rows[0].completed_at).toBeNull();
  });

  test("second submit is idempotent — submitted_at unchanged, no error", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...VALID_DECLARATIONS }),
    );
    const { rows: first } = await dbPool.query(
      "select submitted_at from public.applicants where id = $1",
      [applicantId],
    );

    const secondResult = await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectRpcSuccess(secondResult);

    const { rows: second } = await dbPool.query(
      "select submitted_at, status from public.applicants where id = $1",
      [applicantId],
    );
    expect(second[0].submitted_at).toEqual(first[0].submitted_at);
    expect(second[0].status).toBe("submitted");
  });

  test("complete non-EU applicant: permit dates are optional, submission still succeeds", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeNonEuApplicantProfile(client, applicantId, { residencePermitValidUntil: null, workPermitValidUntil: null }, { employmentV2: true });

    const result = await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectRpcSuccess(result);
  });

  test("complete non-EU applicant: submission also succeeds with both permit dates supplied", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeNonEuApplicantProfile(client, applicantId, { residencePermitValidUntil: "2028-01-01", workPermitValidUntil: "2028-06-15" }, { employmentV2: true });

    const result = await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectRpcSuccess(result);
  });

  describe("negative completeness matrix", () => {
    test("missing required personal data (no personal data saved) rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    test("EU-status mismatch/drift (is_eu_citizen out of sync with nationality) rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      // Force a drift directly — no live RPC allows nationality and
      // is_eu_citizen to disagree, so this simulates historical drift.
      await dbPool.query(
        "update public.applicant_profiles set is_eu_citizen = false where applicant_id = $1",
        [applicantId],
      );
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    test("missing address rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
      // Deliberately skip update_address.
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    test("missing Employment required answers rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
      await client.rpc("update_address", {
        p_applicant_id: applicantId,
        p_street: "Teststr", p_house_number: "1", p_address_addition: null,
        p_postal_code: "10115", p_city: "Berlin", p_country: "Deutschland",
        p_contact_phone: "+49 151 00000000",
      });
      // Skip update_employment entirely.
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    test("missing bank fields rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      // Clear a required bank field directly to simulate "never saved".
      await dbPool.query(
        "update public.applicant_profiles set account_holder = null where applicant_id = $1",
        [applicantId],
      );
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    // Mannheim pilot ticket: place_of_birth/country_of_birth/gender/
    // marital_status move from optional to required (personal-data-schema.ts
    // and 20260825050000_require_personal_data_fields_for_submission.sql).
    // update_personal_data itself still just persists whatever it's given
    // (see personal-data.test.ts — no completeness enforcement there by
    // design), so this exercises the actual bug scenario: a column left
    // null in the database, caught only at the final submission gate.
    test.each([
      ["place_of_birth"],
      ["country_of_birth"],
      ["salutation"],
      ["gender"],
      ["marital_status"],
      ["branch"],
    ])("missing personal data field %s rejects with P0004", async (column) => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      await dbPool.query(
        `update public.applicant_profiles set ${column} = null where applicant_id = $1`,
        [applicantId],
      );
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    test("Tax ID left null still allows a successful submission (Tax ID is optional)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      const { data } = await client
        .from("applicant_profiles")
        .select("tax_id")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.tax_id).toBeNull();

      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcSuccess(result);
    });

    // Ticket P1-A2 — the optional Sozialversicherungsnummer never gates
    // submission, whether left NULL (every existing applicant) or supplied.
    test("Sozialversicherungsnummer left null still allows a successful submission (optional)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      const { data } = await client
        .from("applicant_profiles")
        .select("social_security_number")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.social_security_number).toBeNull();

      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          ...VALID_DECLARATIONS,
        }),
      );
      const { data: applicant } = await client
        .from("applicants")
        .select("status, current_step")
        .eq("id", applicantId)
        .single();
      expect(applicant?.status).toBe("submitted");
      expect(applicant?.current_step).toBeGreaterThanOrEqual(8);
    });

    test("a supplied Sozialversicherungsnummer also submits successfully and is kept", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      expectRpcSuccess(
        await saveValidBankDetails(client, applicantId, { socialSecurityNumber: "65170839J003" }),
      );

      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          ...VALID_DECLARATIONS,
        }),
      );
      const { data } = await client
        .from("applicant_profiles")
        .select("social_security_number")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.social_security_number).toBe("65170839J003");
    });

    // Regression test (production bug, 20260825000000_fix_desired_start_date_
    // completeness_check.sql): Ticket 5.11.3 made desiredStartDate optional
    // at the schema level (lib/onboarding/employment-schema.ts — "empty is
    // always valid"), but submit_applicant_onboarding kept requiring it
    // non-null until this fix, so a real applicant who legitimately left it
    // blank could never submit. completeEuApplicantProfile always supplies
    // a date (see its own call to saveValidEmployment), so this exercises
    // update_employment directly with desiredStartDate left at its default
    // null instead, to reproduce exactly what a real "left it blank"
    // applicant's stored row looks like.
    test("desired start date left blank still allows a successful submission (desired start date is optional)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
      await saveValidAddress(client, applicantId);
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId));
      await saveValidBankDetails(client, applicantId);
      await saveValidAdditionalInfo(client, applicantId);

      const { data } = await client
        .from("applicant_profiles")
        .select("desired_start_date")
        .eq("applicant_id", applicantId)
        .single();
      expect(data?.desired_start_date).toBeNull();

      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcSuccess(result);
    });

    test("missing Additional Information rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" });
      await client.rpc("update_address", {
        p_applicant_id: applicantId,
        p_street: "Teststr", p_house_number: "1", p_address_addition: null,
        p_postal_code: "10115", p_city: "Berlin", p_country: "Deutschland",
        p_contact_phone: "+49 151 00000000",
      });
      // Skip update_additional_info entirely (insurance fields remain null).
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcError(result, "P0004");
    });

    test("missing declarations (false where true required) rejects with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
        p_information_correct: false,
      });
      expectRpcError(result, "P0004");
    });

    test("document authenticity required only when a qualifying document exists", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });

      const { data: reqs } = await client
        .from("applicant_document_requirements")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "infection_protection_instruction");
      const requirementId = reqs![0].id;
      const fixture = tinyPngFixture();
      const prep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: applicantId,
          p_requirement_id: requirementId,
          p_original_filename: fixture.filename,
          p_mime_type: fixture.mimeType,
          p_file_size: fixture.fileSize,
          p_replaced_document_id: null,
        }),
      )[0] as { document_id: string; storage_path: string };
      await uploadTinyFixture(client, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id });

      // A qualifying document now exists — submitting with
      // document_authenticity_confirmed=false must be rejected.
      const rejected = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
        p_document_authenticity_confirmed: false,
      });
      expectRpcError(rejected, "P0004");

      // Confirming it succeeds.
      const accepted = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
        p_document_authenticity_confirmed: true,
      });
      expectRpcSuccess(accepted);
    });

    test("missing documents remain non-blocking when no qualifying document exists", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
      // Zero documents uploaded at all — submission still succeeds.
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        ...VALID_DECLARATIONS,
      });
      expectRpcSuccess(result);
    });
  });

  test("archived applicant is rejected (not idempotent, not in_progress)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    await dbPool.query("update public.applicants set status = 'archived' where id = $1", [applicantId]);

    const result = await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectRpcError(result, "P0003");
  });

  test("completed applicant is rejected (not idempotent, not in_progress)", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    await dbPool.query("update public.applicants set status = 'completed' where id = $1", [applicantId]);

    const result = await client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectRpcError(result, "P0003");
  });

  test("every step-update RPC rejects mutation after submission", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...VALID_DECLARATIONS }),
    );

    expectRpcError(await saveValidPersonalData(client, applicantId), "P0003");
    expectRpcError(
      await client.rpc("update_address", {
        p_applicant_id: applicantId, p_street: "x", p_house_number: "1", p_address_addition: null,
        p_postal_code: "10115", p_city: "Berlin", p_country: "Deutschland", p_contact_phone: "+49 151 00000000",
      }),
      "P0003",
    );
    expectRpcError(
      await client.rpc("update_employment", {
        p_applicant_id: applicantId, p_current_status: "job_seeking", p_other_current_status: null,
        p_desired_start_date: null, p_has_secondary_employment: false, p_secondary_employment_type: null,
        p_secondary_employment_other: null, p_apprenticeship_company_name: null,
      }),
      "P0003",
    );
    expectRpcError(
      await client.rpc("update_bank_details", {
        p_applicant_id: applicantId, p_account_holder: "x", p_iban: "DE89370400440532013000", p_tax_id: null,
        p_social_security_number: "65170839J003",
      }),
      "P0003",
    );
    expectRpcError(
      await client.rpc("update_additional_info", {
        p_applicant_id: applicantId, p_insurance_type: "gesetzlich", p_insurance_status: "self",
        p_provider_name: "AOK", p_residence_permit_valid_until: null, p_work_permit_valid_until: null,
      }),
      "P0003",
    );
  });

  test("document mutation RPCs reject after submission", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...VALID_DECLARATIONS }),
    );

    const { data: reqs } = await client
      .from("applicant_document_requirements")
      .select("id")
      .eq("applicant_id", applicantId)
      .eq("document_type", "infection_protection_instruction");

    expectRpcError(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: reqs![0].id,
        p_original_filename: "after-submit.png",
        p_mime_type: "image/png",
        p_file_size: 500,
        p_replaced_document_id: null,
      }),
      "P0003",
    );
  });

  test("recovery still establishes a read-only session without changing status", async () => {
    const { applicantId, email } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...VALID_DECLARATIONS }),
    );

    const { hashResumeToken, generateResumeToken, generateResumeTokenId } = await import("@/lib/applicants/tokens");
    const rawToken = generateResumeToken();
    const created = expectRpcSuccess(
      await client.rpc("create_applicant_recovery_token", {
        p_normalized_email: email.toLowerCase(),
        p_token_hash: hashResumeToken(rawToken),
        p_expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      }),
    )[0] as { eligible: boolean };
    expect(created.eligible).toBe(true);

    const consumed = expectRpcSuccess(
      await client.rpc("consume_applicant_recovery_token", {
        p_token_hash: hashResumeToken(rawToken),
        p_new_resume_token_id: generateResumeTokenId(),
        p_new_resume_token_hash: hashResumeToken(generateResumeToken()),
      }),
    )[0] as { status: string; current_step: number };
    expect(consumed.status).toBe("submitted");

    const { data } = await client.from("applicants").select("status").eq("id", applicantId).single();
    expect(data?.status).toBe("submitted");
  });

  test("anon cannot execute submit_applicant_onboarding", async () => {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    const anon = createTestAnonClient();
    const result = await anon.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...VALID_DECLARATIONS,
    });
    expectPermissionDenied(result);
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("submission RPC tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
