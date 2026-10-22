import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidAddress,
  saveValidBankDetails,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { bankDetailsNeedAttention, bankDetailsSchema } from "@/lib/onboarding/bank-details-schema";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import {
  callStaffUpdate,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  getEditState,
  listChanges,
  saveSection,
} from "../../helpers/staff-edit-fixtures";

// BANK-01 (migration 20261023090000_bank_details_validation.sql): the database
// itself refuses a missing/blank account holder and an invalid IBAN in
// update_bank_details, submit_applicant_onboarding and — for the bank section —
// staff_update_applicant_profile. All data is synthetic.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Skip safety: like every database test in this repository, the suite below is
// skipped when no isolated test database is configured (a developer machine
// without a local Supabase stack). CI must never get that silent pass: its
// `integration` job writes .env.test.local through scripts/ci/setup-local-supabase.sh,
// so TEST_ENVIRONMENT=true is always present there. If it is ever missing (a
// broken setup step, a changed env file name), this test turns the skip into a
// failure instead of a green run without any database assertion.
test.runIf(process.env.CI === "true" && !hasIsolatedTestEnvironment)(
  "BANK-01 database tests must not be skipped in CI: TEST_ENVIRONMENT is not 'true'",
  () => {
    throw new Error(
      "CI did not provide the isolated test database (TEST_ENVIRONMENT !== 'true'); the BANK-01 integration tests would have been skipped silently.",
    );
  },
);

const VALID_IBAN = "DE89370400440532013000";
const INVALID_IBAN = "DE89370400440532013001"; // bad Mod-97 checksum
const DECLARATIONS = {
  p_information_correct: true,
  p_privacy_notice_acknowledged: true,
  p_document_authenticity_confirmed: false,
  p_privacy_notice_version: "test-v1",
};

describe.skipIf(!hasIsolatedTestEnvironment)("BANK-01 mandatory account holder and valid IBAN", { timeout: 120_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  let office: { userId: string; role: "office" };
  let lohn: { userId: string; role: "lohn" };

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    const o = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" });
    office = { userId: o.userId, role: "office" };
    const l = await ensureTestLohnUser(client, { email: lohnEmail, password: "Lohn-Test-Password-1!", fullName: "Lena Lohn" });
    lohn = { userId: l.userId, role: "lohn" };
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await pool.end();
  });

  test("canary: the database under test has the BANK-01 validation (the suite is not running against a stale schema)", async () => {
    const { rows } = await pool.query(
      `select p.proname from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname in ('update_bank_details', 'internal_submit_applicant_onboarding', 'staff_update_applicant_profile')
          and pg_get_functiondef(p.oid) like '%BANK-01%'
        order by p.proname`,
    );
    // EIN-01B: the submit body (with its BANK-01 gate) lives in the internal function; the public
    // five-argument and v2 entry points are thin wrappers around it.
    expect(rows.map((row) => row.proname)).toEqual([
      "internal_submit_applicant_onboarding",
      "staff_update_applicant_profile",
      "update_bank_details",
    ]);
  });

  async function draft(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  async function completeDraft(): Promise<string> {
    const applicantId = await draft();
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    return applicantId;
  }

  async function bankRow(applicantId: string) {
    const { rows } = await pool.query(
      `select p.account_holder, p.iban, a.current_step, a.last_activity_at, a.status
         from public.applicant_profiles p join public.applicants a on a.id = p.applicant_id
        where p.applicant_id = $1`,
      [applicantId],
    );
    return rows[0] as { account_holder: string | null; iban: string | null; current_step: number; last_activity_at: Date; status: string };
  }

  const submit = (applicantId: string) =>
    client.rpc("submit_applicant_onboarding", { p_applicant_id: applicantId, ...DECLARATIONS });

  // ---------------------------------------------------------------------
  describe("update_bank_details", () => {
    test.each([
      ["null", null],
      ["empty", ""],
      ["spaces only", "   "],
      ["tabs and newlines only", "\t \n"],
      ["101 characters", "A".repeat(101)],
    ])("rejects a %s account holder with P0004 / account_holder:invalid and persists nothing", async (_label, holder) => {
      const id = await draft();
      expectRpcSuccess(await saveValidBankDetails(client, id, { accountHolder: "Erika Beispiel" }));
      const before = await bankRow(id);

      const error = expectRpcError(
        await saveValidBankDetails(client, id, { accountHolder: holder as string, iban: "DE02120300000000202051" }),
        "P0004",
      );
      expect(error.hint).toBe("account_holder:invalid");

      const after = await bankRow(id);
      expect(after.account_holder).toBe("Erika Beispiel");
      expect(after.iban).toBe(VALID_IBAN);
      expect(after.current_step).toBe(before.current_step);
      expect(after.last_activity_at).toEqual(before.last_activity_at);
    });

    test("a refused first bank save leaves a bare draft completely untouched (no banking, tax or SSN data, no current_step or last_activity_at change)", async () => {
      const id = await draft();
      const before = await pool.query("select * from public.applicant_profiles where applicant_id = $1", [id]);
      const stepBefore = await bankRow(id);
      expect(stepBefore.current_step).toBeLessThan(5);

      expectRpcError(
        await saveValidBankDetails(client, id, {
          accountHolder: "   ",
          iban: VALID_IBAN,
          taxId: "86095742719",
          socialSecurityNumber: "65170839J003",
        }),
        "P0004",
      );
      expectRpcError(
        await saveValidBankDetails(client, id, {
          accountHolder: "Erika Beispiel",
          iban: INVALID_IBAN,
          taxId: "86095742719",
          socialSecurityNumber: "65170839J003",
        }),
        "P0004",
      );

      const after = await pool.query("select * from public.applicant_profiles where applicant_id = $1", [id]);
      expect(after.rows[0]).toEqual(before.rows[0]); // incl. updated_at, tax_id, social_security_number, account_holder, iban
      const stepAfter = await bankRow(id);
      expect(stepAfter.current_step).toBe(stepBefore.current_step);
      expect(stepAfter.last_activity_at).toEqual(stepBefore.last_activity_at);
    });

    test("accepts exactly 100 characters", async () => {
      const id = await draft();
      expectRpcSuccess(await saveValidBankDetails(client, id, { accountHolder: "A".repeat(100) }));
      expect((await bankRow(id)).account_holder).toBe("A".repeat(100));
    });

    test.each([
      ["a wrong checksum", INVALID_IBAN],
      ["garbage", "not-a-real-iban-at-all"],
      ["empty", ""],
      ["null", null],
      ["too short", "DE89"],
    ])("rejects %s IBAN with P0004 / iban:invalid and persists nothing", async (_label, iban) => {
      const id = await draft();
      expectRpcSuccess(await saveValidBankDetails(client, id));
      const before = await bankRow(id);

      const error = expectRpcError(
        await saveValidBankDetails(client, id, { accountHolder: "Neuer Name", iban: iban as string }),
        "P0004",
      );
      expect(error.hint).toBe("iban:invalid");

      const after = await bankRow(id);
      expect(after.account_holder).toBe("Max Mustermann");
      expect(after.iban).toBe(VALID_IBAN);
      expect(after.current_step).toBe(before.current_step);
    });

    test("a valid IBAN is accepted; one with spaces and lowercase is accepted and stored exactly as supplied", async () => {
      const id = await draft();
      expectRpcSuccess(await saveValidBankDetails(client, id, { iban: VALID_IBAN }));
      expect((await bankRow(id)).iban).toBe(VALID_IBAN);

      expectRpcSuccess(await saveValidBankDetails(client, id, { iban: "de89 3704 0044 0532 0130 00" }));
      expect((await bankRow(id)).iban).toBe("de89 3704 0044 0532 0130 00");
    });

    test("a successful save still advances current_step and last_activity_at", async () => {
      const id = await draft();
      const before = await bankRow(id);
      expectRpcSuccess(await saveValidBankDetails(client, id));
      const after = await bankRow(id);
      expect(after.current_step).toBeGreaterThanOrEqual(5);
      expect(after.last_activity_at.getTime()).toBeGreaterThan(before.last_activity_at.getTime());
    });

    test("error ordering is unchanged: a submitted applicant gets P0003, an unknown applicant P0002, before any P0004", async () => {
      const id = await completeDraft();
      expectRpcSuccess(await submit(id));
      expectRpcError(await saveValidBankDetails(client, id, { accountHolder: "", iban: "x" }), "P0003");

      expectRpcError(
        await client.rpc("update_bank_details", {
          p_applicant_id: randomUUID(), p_account_holder: "", p_iban: "x", p_tax_id: null, p_social_security_number: null,
        }),
        "P0002",
      );
    });

    test("existing incomplete drafts stay accessible: unrelated steps still save, and bank can be filled later", async () => {
      const id = await draft();
      expect(await bankRow(id)).toMatchObject({ account_holder: null, iban: null, status: "in_progress" });
      expectRpcSuccess(await saveValidPersonalData(client, id));
      expectRpcSuccess(await saveValidAddress(client, id));
      expect(await bankRow(id)).toMatchObject({ account_holder: null, iban: null });
      expectRpcSuccess(await saveValidBankDetails(client, id));
      expect(await bankRow(id)).toMatchObject({ account_holder: "Max Mustermann", iban: VALID_IBAN });
    });

    test("a legacy-invalid draft remains readable and is repaired by a valid save", async () => {
      const id = await draft();
      await pool.query("update public.applicant_profiles set account_holder = '  ', iban = $2 where applicant_id = $1", [id, INVALID_IBAN]);
      const { data } = await client.from("applicant_profiles").select("account_holder, iban").eq("applicant_id", id).single();
      expect(data).toEqual({ account_holder: "  ", iban: INVALID_IBAN });

      expectRpcSuccess(await saveValidBankDetails(client, id));
      expect(await bankRow(id)).toMatchObject({ account_holder: "Max Mustermann", iban: VALID_IBAN });
    });
  });

  // ---------------------------------------------------------------------
  describe("submit_applicant_onboarding", () => {
    test("a complete applicant with a valid holder and IBAN submits", async () => {
      const id = await completeDraft();
      expectRpcSuccess(await submit(id));
      expect((await bankRow(id)).status).toBe("submitted");
    });

    test.each([
      ["spaces only", "   "],
      ["empty", ""],
      ["tabs and newlines", "\t\n "],
    ])("a %s stored account holder is refused with P0004 / bank_details_invalid and nothing is written", async (_label, holder) => {
      const id = await completeDraft();
      await pool.query("update public.applicant_profiles set account_holder = $2 where applicant_id = $1", [id, holder]);

      const error = expectRpcError(await submit(id), "P0004");
      expect(error.hint).toBe("bank_details_invalid");

      expect((await bankRow(id)).status).toBe("in_progress");
      const { rows } = await pool.query("select count(*)::int as n from public.applicant_office_workflow where applicant_id = $1", [id]);
      expect(rows[0].n).toBe(0);
      const { rows: profile } = await pool.query(
        "select declarations_confirmed_at from public.applicant_profiles where applicant_id = $1",
        [id],
      );
      expect(profile[0].declarations_confirmed_at).toBeNull();
    });

    test.each([
      ["a wrong checksum", INVALID_IBAN],
      ["garbage", "not-an-iban"],
      ["an empty string", ""],
    ])("an invalid stored IBAN (%s) is refused with P0004 / bank_details_invalid", async (_label, iban) => {
      const id = await completeDraft();
      await pool.query("update public.applicant_profiles set iban = $2 where applicant_id = $1", [id, iban]);
      const error = expectRpcError(await submit(id), "P0004");
      expect(error.hint).toBe("bank_details_invalid");
      expect((await bankRow(id)).status).toBe("in_progress");
    });

    test("a valid IBAN stored with spaces and lowercase letters still submits (judged normalized)", async () => {
      const id = await completeDraft();
      await pool.query("update public.applicant_profiles set iban = $2 where applicant_id = $1", [id, "de89 3704 0044 0532 0130 00"]);
      expectRpcSuccess(await submit(id));
      expect((await bankRow(id)).status).toBe("submitted");
    });

    test("a NULL account holder or IBAN keeps the generic completeness error without the bank hint", async () => {
      const id = await completeDraft();
      await pool.query("update public.applicant_profiles set account_holder = null where applicant_id = $1", [id]);
      const error = expectRpcError(await submit(id), "P0004");
      expect(error.hint).toBeNull();
      expect(error.message).toMatch(/incomplete/);
    });

    test("a NULL IBAN keeps the generic completeness error without the bank hint and writes nothing", async () => {
      const id = await completeDraft();
      await pool.query("update public.applicant_profiles set iban = null where applicant_id = $1", [id]);
      const error = expectRpcError(await submit(id), "P0004");
      expect(error.hint).toBeNull();
      expect(error.message).toMatch(/incomplete/);
      expect((await bankRow(id)).status).toBe("in_progress");
      const { rows } = await pool.query("select count(*)::int as n from public.applicant_office_workflow where applicant_id = $1", [id]);
      expect(rows[0].n).toBe(0);
    });

    test("error ordering: the generic completeness check comes first, the bank check before the employment gate", async () => {
      // a missing required column AND a blank holder -> generic incomplete, no bank hint
      const first = await completeDraft();
      await pool.query("update public.applicant_profiles set place_of_birth = null, account_holder = '' where applicant_id = $1", [first]);
      const generic = expectRpcError(await submit(first), "P0004");
      expect(generic.hint).toBeNull();

      // a blank holder AND incomplete employment answers -> the bank error (P0004), not P0008
      const second = await completeDraft();
      await pool.query(
        "update public.applicant_profiles set account_holder = ' ', had_temp_agency_employment_18m = null where applicant_id = $1",
        [second],
      );
      const bank = expectRpcError(await submit(second), "P0004");
      expect(bank.hint).toBe("bank_details_invalid");

      // valid bank details, incomplete employment answers -> the existing P0008 gate is unchanged
      const third = await completeDraft();
      await pool.query("update public.applicant_profiles set had_temp_agency_employment_18m = null where applicant_id = $1", [third]);
      const employment = expectRpcError(await submit(third), "P0008");
      expect(employment.hint).toBe("employment_incomplete");
    });

    test("the refused draft stays accessible and submits after the bank step is corrected", async () => {
      const id = await completeDraft();
      await pool.query("update public.applicant_profiles set account_holder = '', iban = $2 where applicant_id = $1", [id, INVALID_IBAN]);
      expectRpcError(await submit(id), "P0004");

      // the draft is still readable and the bank step can be saved again
      const { data } = await client.from("applicant_profiles").select("account_holder, iban").eq("applicant_id", id).single();
      expect(data).toEqual({ account_holder: "", iban: INVALID_IBAN });
      expectRpcSuccess(await saveValidBankDetails(client, id, { accountHolder: "Erika Beispiel" }));
      expectRpcSuccess(await submit(id));
      expect((await bankRow(id)).status).toBe("submitted");
    });

    test("repeated submission stays idempotent, even if the bank data is later damaged (replay returns before any check)", async () => {
      const id = await completeDraft();
      expectRpcSuccess(await submit(id));
      const { rows: first } = await pool.query("select submitted_at from public.applicants where id = $1", [id]);

      await pool.query("update public.applicant_profiles set account_holder = '', iban = $2 where applicant_id = $1", [id, INVALID_IBAN]);
      expectRpcSuccess(await submit(id));

      const { rows: second } = await pool.query("select submitted_at, status from public.applicants where id = $1", [id]);
      expect(second[0].submitted_at).toEqual(first[0].submitted_at);
      expect(second[0].status).toBe("submitted");
      const { rows: events } = await pool.query("select count(*)::int as n from public.applicant_workflow_events where applicant_id = $1", [id]);
      expect(events[0].n).toBe(1);
    });
  });

  // ---------------------------------------------------------------------
  describe("staff_update_applicant_profile", () => {
    test("saving the bank section refuses an unchanged legacy blank holder until corrected", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await pool.query("update public.applicant_profiles set account_holder = '' where applicant_id = $1", [id]);

      const state = await getEditState(client, office.userId, "office", id);
      const values = await currentSectionValues(pool, id, "bank");
      const refused = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank", values, version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("account_holder:invalid");
      expect((await bankRow(id)).account_holder).toBe("");

      const fixed = await saveSection(client, office, id, "bank", { account_holder: "Erika Beispiel" }, pool);
      expect(fixed.outcome).toBe("saved");
      expect((await bankRow(id)).account_holder).toBe("Erika Beispiel");
    });

    test("saving the bank section refuses an unchanged legacy invalid IBAN, even when only the holder changes", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await pool.query("update public.applicant_profiles set iban = $2 where applicant_id = $1", [id, INVALID_IBAN]);

      const state = await getEditState(client, office.userId, "office", id);
      const values = { ...(await currentSectionValues(pool, id, "bank")), account_holder: "Erika Beispiel" };
      const refused = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank", values, version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("iban:invalid");
      expect((await bankRow(id)).account_holder).not.toBe("Erika Beispiel");
    });

    test("a whitespace-only or over-long holder, and an invalid new IBAN, are refused", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, "bank");
      const attempt = (overrides: Record<string, unknown>) =>
        callStaffUpdate(client, {
          actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
          values: { ...current, ...overrides }, version: state.version,
        });
      expect(expectRpcError(await attempt({ account_holder: "   " }), "P0004").hint).toBe("account_holder:invalid");
      expect(expectRpcError(await attempt({ account_holder: "A".repeat(101) }), "P0004").hint).toBe("account_holder:invalid");
      expect(expectRpcError(await attempt({ iban: INVALID_IBAN }), "P0004").hint).toBe("iban:invalid");
      expect(expectRpcError(await attempt({ iban: "" }), "P0004").hint).toBe("iban:invalid");
    });

    test.each([
      ["a tab", "\t"],
      ["a newline", "\n"],
      ["a carriage return", "\r"],
      ["tabs, newlines and spaces", " \t\n\r "],
      ["a no-break space", "\u00a0"],
      ["an ideographic space", "\u3000"],
    ])("a holder made only of %s is refused like a blank one (consistent with the other two RPCs)", async (_label, holder) => {
      const id = await createSubmittedApplicant(client, tracker);
      const state = await getEditState(client, office.userId, "office", id);
      const refused = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
        values: { ...(await currentSectionValues(pool, id, "bank")), account_holder: holder }, version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("account_holder:invalid");
      expect((await bankRow(id)).account_holder).toBe("Max Mustermann");
    });

    test("an unchanged stored tab-only holder is refused too when the bank section is saved, and unrelated sections are not blocked", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await pool.query("update public.applicant_profiles set account_holder = E'\\t' where applicant_id = $1", [id]);
      expect((await bankRow(id)).account_holder).toBe("\t");

      const state = await getEditState(client, office.userId, "office", id);
      const refused = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
        values: await currentSectionValues(pool, id, "bank"), version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("account_holder:invalid");

      expect((await saveSection(client, office, id, "address", { city: "Teststadt" }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "bank", { account_holder: "Erika Beispiel" }, pool)).outcome).toBe("saved");
    });

    test("KNOWN DIFFERENCE (documented in the migration): a holder of only U+FEFF is trimmed by JavaScript but not recognized as blank by PostgreSQL", async () => {
      // The form (Zod) refuses it first, so this only documents the database-side backstop.
      expect(bankDetailsSchema.safeParse({ accountHolder: "\ufeff", iban: VALID_IBAN, taxId: "", taxIdProvidedToOtherEmployer: "no", socialSecurityNumber: "" }).success).toBe(false);
      const id = await draft();
      expectRpcSuccess(await saveValidBankDetails(client, id, { accountHolder: "\ufeff" }));
    });

    test("account-holder length boundary: exactly 100 characters is saved, 101 is refused", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, "bank");
      const refused = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
        values: { ...current, account_holder: "A".repeat(101) }, version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("account_holder:invalid");
      expect((await bankRow(id)).account_holder).toBe("Max Mustermann");

      const saved = await saveSection(client, office, id, "bank", { account_holder: "A".repeat(100) }, pool);
      expect(saved.outcome).toBe("saved");
      expect((await bankRow(id)).account_holder).toBe("A".repeat(100));
    });

    test("an unchanged invalid IBAN with an otherwise valid holder is refused even when NOTHING is submitted as changed", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await pool.query("update public.applicant_profiles set iban = $2 where applicant_id = $1", [id, INVALID_IBAN]);
      const eventsBefore = await pool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [id]);
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, "bank");
      expect(current).toEqual({ account_holder: "Max Mustermann", iban: INVALID_IBAN });

      const refused = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank", values: current, version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("iban:invalid");
      const eventsAfter = await pool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [id]);
      expect(eventsAfter.rows[0].n).toBe(eventsBefore.rows[0].n);
      expect((await bankRow(id)).iban).toBe(INVALID_IBAN);
    });

    test("conflict takes precedence over validation: a stale version with invalid bank values returns 'conflict', not P0004, and writes nothing", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const stale = await getEditState(client, office.userId, "office", id);
      // somebody else saves first: the version moves on
      expect((await saveSection(client, office, id, "address", { city: "Zwischenstadt" }, pool)).outcome).toBe("saved");
      const fresh = await getEditState(client, office.userId, "office", id);
      expect(fresh.version).not.toBe(stale.version);
      const eventsBefore = await pool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [id]);

      const current = await currentSectionValues(pool, id, "bank");
      const result = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
        values: { ...current, account_holder: "   ", iban: INVALID_IBAN }, version: stale.version,
      });
      const rows = expectRpcSuccess(result) as Array<{ outcome: string; version: string }>;
      expect(rows[0].outcome).toBe("conflict");
      expect(rows[0].version).toBe(fresh.version);

      expect(await bankRow(id)).toMatchObject({ account_holder: "Max Mustermann", iban: VALID_IBAN });
      const eventsAfter = await pool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [id]);
      expect(eventsAfter.rows[0].n).toBe(eventsBefore.rows[0].n);

      // with the CURRENT version the same invalid values are refused with P0004
      const current2 = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
        values: { ...current, account_holder: "   ", iban: INVALID_IBAN }, version: fresh.version,
      });
      expectRpcError(current2, "P0004");
    });

    test("a refused staff bank save changes nothing: no banking data, no version bump, no audit event", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const before = await pool.query("select * from public.applicant_profiles where applicant_id = $1", [id]);
      const eventsBefore = await pool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [id]);
      const state = await getEditState(client, office.userId, "office", id);

      expectRpcError(
        await callStaffUpdate(client, {
          actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
          values: { account_holder: "Erika Beispiel", iban: INVALID_IBAN }, version: state.version,
        }),
        "P0004",
      );

      const after = await pool.query("select * from public.applicant_profiles where applicant_id = $1", [id]);
      expect(after.rows[0]).toEqual(before.rows[0]);
      expect((await getEditState(client, office.userId, "office", id)).version).toBe(state.version);
      const eventsAfter = await pool.query("select count(*)::int as n from public.applicant_change_events where applicant_id = $1", [id]);
      expect(eventsAfter.rows[0].n).toBe(eventsBefore.rows[0].n);
    });

    test("a valid correction is saved, the IBAN spelling is normalized and the audit trail stays masked", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const result = await saveSection(client, office, id, "bank", { iban: "de02 1203 0000 0000 2020 51" }, pool);
      expect(result.outcome).toBe("saved");
      expect(result.changed_fields).toEqual(["iban"]);
      expect((await bankRow(id)).iban).toBe("DE02120300000000202051");

      const [event] = await listChanges(client, office.userId, "office", id);
      expect(event.fields).toEqual([
        { field_key: "iban", previous_value: "•••• 3000", new_value: "•••• 2051", redaction: "masked_last4" },
      ]);
      expect(JSON.stringify(event)).not.toContain(VALID_IBAN);
      expect(JSON.stringify(event)).not.toContain("DE02120300000000202051");
    });

    test("an unchanged, valid bank section still reports no_change", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const result = await saveSection(client, office, id, "bank", {}, pool);
      expect(result.outcome).toBe("no_change");
    });

    test("other sections are not blocked by legacy-invalid bank data and never touch it", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await pool.query("update public.applicant_profiles set account_holder = '', iban = $2 where applicant_id = $1", [id, INVALID_IBAN]);

      const address = await saveSection(client, office, id, "address", { city: "Teststadt" }, pool);
      expect(address.outcome).toBe("saved");
      const tax = await saveSection(client, office, id, "tax", { tax_id: "86095742719" }, pool);
      expect(tax.outcome).toBe("saved");
      const personal = await saveSection(client, office, id, "personal", { last_name: "Beispiel" }, pool);
      expect(personal.outcome).toBe("saved");

      expect(await bankRow(id)).toMatchObject({ account_holder: "", iban: INVALID_IBAN });
      const events = await listChanges(client, office.userId, "office", id);
      expect(events.flatMap((event) => event.fields.map((field) => field.field_key))).not.toContain("iban");
    });

    test("Lohn is held to the same rule on an exported applicant", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await exportApplicant(client, id, office.userId);
      await pool.query("update public.applicant_profiles set account_holder = '   ' where applicant_id = $1", [id]);

      const state = await getEditState(client, lohn.userId, "lohn", id);
      const refused = await callStaffUpdate(client, {
        actorUserId: lohn.userId, role: "lohn", applicantId: id, section: "bank",
        values: await currentSectionValues(pool, id, "bank"), version: state.version,
      });
      expect(expectRpcError(refused, "P0004").hint).toBe("account_holder:invalid");

      // an unrelated Lohn correction is not blocked by the legacy blank holder
      const address = await saveSection(client, lohn, id, "address", { city: "Lohnstadt" }, pool);
      expect(address.outcome).toBe("saved");

      const fixed = await saveSection(client, lohn, id, "bank", { account_holder: "Erika Beispiel" }, pool);
      expect(fixed.outcome).toBe("saved");
    });

    test("staff authorization is unchanged: a stranger is refused (42501) before any validation", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const state = await getEditState(client, office.userId, "office", id);
      const result = await callStaffUpdate(client, {
        actorUserId: randomUUID(), role: "office", applicantId: id, section: "bank",
        values: { account_holder: "", iban: "x" }, version: state.version,
      });
      expectRpcError(result, "42501");
    });
  });

  // ---------------------------------------------------------------------
  // The form (Zod schema), the Review guidance (bankDetailsNeedAttention) and
  // the database must call the same inputs valid or invalid. Inputs are raw
  // (unnormalized), so the RPC's own normalization is compared with Zod's.
  // U+FEFF / U+0085 are the documented differences and deliberately absent.
  describe("database / TypeScript validation parity", () => {
    const HOLDERS: Array<[string, string]> = [
      ["a normal name", "Erika Beispiel"],
      ["a name with surrounding spaces", "  Erika Beispiel  "],
      ["empty", ""],
      ["spaces", "     "],
      ["a tab", "\t"],
      ["a newline", "\n"],
      ["a no-break space", "\u00a0"],
      ["an ideographic space", "\u3000"],
      ["100 characters", "A".repeat(100)],
      ["101 characters", "A".repeat(101)],
      ["100 characters plus surrounding spaces", `  ${"A".repeat(100)}  `],
      ["umlauts", "Jürgen Müller-Lüdenscheidt"],
    ];
    const IBANS: Array<[string, string]> = [
      ["a valid IBAN", VALID_IBAN],
      ["lowercase with spaces", "de89 3704 0044 0532 0130 00"],
      ["spaces and tabs inside", "DE89\t3704 0044 0532 0130 00"],
      ["a wrong checksum", INVALID_IBAN],
      ["too short", "DE89"],
      ["garbage", "not-a-real-iban-at-all"],
      ["empty", ""],
      ["only spaces", "    "],
      ["another country, valid", "GB29NWBK60161331926819"],
    ];

    test("update_bank_details accepts exactly what the Zod schema accepts", async () => {
      const id = await draft();
      const disagreements: string[] = [];
      for (const [holderLabel, holder] of HOLDERS) {
        for (const [ibanLabel, iban] of IBANS) {
          const zod = bankDetailsSchema.safeParse({ accountHolder: holder, iban, taxId: "", taxIdProvidedToOtherEmployer: "no", socialSecurityNumber: "" }).success;
          const result = await saveValidBankDetails(client, id, { accountHolder: holder, iban });
          const database = result.error === null;
          if (!database && result.error?.code !== "P0004") throw new Error(`unexpected error ${result.error?.code}`);
          if (zod !== database) disagreements.push(`${holderLabel} / ${ibanLabel}: zod=${zod} database=${database}`);
        }
      }
      expect(disagreements).toEqual([]);
    });

    test("the Review guidance and submit_applicant_onboarding agree on stored values", async () => {
      const cases: Array<[string, string, string]> = [
        ["valid", "Erika Beispiel", VALID_IBAN],
        ["valid, lowercase with spaces", "Erika Beispiel", "de89 3704 0044 0532 0130 00"],
        ["spaces-only holder", "   ", VALID_IBAN],
        ["tab-only holder", "\t", VALID_IBAN],
        ["empty holder", "", VALID_IBAN],
        ["wrong IBAN checksum", "Erika Beispiel", INVALID_IBAN],
        ["empty IBAN", "Erika Beispiel", ""],
      ];
      for (const [label, holder, iban] of cases) {
        const id = await completeDraft();
        await pool.query("update public.applicant_profiles set account_holder = $2, iban = $3 where applicant_id = $1", [id, holder, iban]);
        const needsAttention = bankDetailsNeedAttention({ accountHolder: holder, iban });
        const result = await submit(id);
        const refused = result.error !== null;
        if (refused) expect(expectRpcError(result, "P0004").hint === "bank_details_invalid" || iban === "", label).toBe(true);
        expect({ label, needsAttention }).toEqual({ label, needsAttention: refused });
      }
    });
  });

  // ---------------------------------------------------------------------
  describe("function properties and grants are unchanged", () => {
    const FUNCTIONS = [
      "update_bank_details",
      "submit_applicant_onboarding",
      "staff_update_applicant_profile",
    ];

    test("SECURITY DEFINER, empty search_path, executable by service_role only", async () => {
      const { rows } = await pool.query(
        `select p.proname,
                p.prosecdef,
                p.proconfig::text as config,
                has_function_privilege('public', p.oid, 'EXECUTE') as pub,
                has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = any ($1)
          order by p.proname`,
        [FUNCTIONS],
      );
      expect(rows.map((row) => row.proname)).toEqual([...FUNCTIONS].sort());
      for (const row of rows) {
        expect(row.prosecdef).toBe(true);
        expect(row.config).toBe('{"search_path=\\"\\""}');
        expect([row.pub, row.anon, row.authenticated, row.service_role]).toEqual([false, false, false, true]);
      }
    });

    test("exactly one signature of each function exists (no overload was introduced)", async () => {
      const { rows } = await pool.query(
        `select p.proname, count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = any ($1) group by p.proname`,
        [FUNCTIONS],
      );
      expect(Object.fromEntries(rows.map((row) => [row.proname, row.n]))).toEqual({
        update_bank_details: 1,
        submit_applicant_onboarding: 1,
        staff_update_applicant_profile: 1,
      });
    });

    test("BANK-01 added no CHECK constraint on the holder/IBAN and no BIC or bank name column (BANK-02 adds the latter later, see bank-identification.test.ts)", async () => {
      const { rows: checks } = await pool.query(
        `select conname from pg_constraint
          where conrelid = 'public.applicant_profiles'::regclass and contype = 'c'
            and pg_get_constraintdef(oid) ~* '(account_holder|iban)'`,
      );
      expect(checks).toEqual([]);
      const { rows: columns } = await pool.query(
        `select column_name from information_schema.columns
          where table_schema = 'public' and table_name = 'applicant_profiles' and column_name ~* '(bic|bank_name)'
          order by column_name`,
      );
      // BANK-02 (20261025100000) introduced exactly these two, derived from the stored IBAN by the server.
      expect(columns).toEqual([{ column_name: "bank_name" }, { column_name: "bic" }]);
    });
  });
});
