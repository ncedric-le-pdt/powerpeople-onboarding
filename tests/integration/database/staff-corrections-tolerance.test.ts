import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import {
  callStaffUpdate,
  countEvents,
  createSubmittedApplicant,
  currentSectionValues,
  getEditState,
  listChanges,
  SECTION_KEYS,
  type StaffUpdateResult,
} from "../../helpers/staff-edit-fixtures";

// Historical-value tolerance, adversarially. The rule under test: a value the
// staff member did NOT change is never re-judged (it was accepted under older
// rules), but nothing can use that tolerance to introduce a new invalid value.
//
// "Unchanged" is decided inside staff_update_applicant_profile by comparing
//   to_jsonb(<stored row>) -> key   with   the normalized payload value
// as jsonb (IS DISTINCT FROM): strings are compared after btrim (empty string
// -> NULL), IBAN / Steuer-ID / SSN after removing whitespace (and upper-casing
// IBAN / SSN), dates as ISO text, booleans and integers as JSON scalars,
// enums as their text. SQL NULL columns appear as JSON null on both sides.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("Staff Bearbeiten — historical-value tolerance", { timeout: 120_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  let officeUserId: string;

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    officeUserId = (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" })).userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await pool.end();
  });

  async function applicant(options: { eu?: boolean } = {}) {
    return createSubmittedApplicant(client, tracker, options);
  }

  async function put(id: string, section: keyof typeof SECTION_KEYS, overrides: Record<string, unknown>, omit: string[] = []) {
    const state = await getEditState(client, officeUserId, "office", id);
    const values = { ...(await currentSectionValues(pool, id, section)), ...overrides };
    for (const key of omit) delete values[key];
    return callStaffUpdate(client, { actorUserId: officeUserId, role: "office", applicantId: id, section, values, version: state.version });
  }

  const outcome = (result: Awaited<ReturnType<typeof put>>): StaffUpdateResult => (result.data as StaffUpdateResult[])[0];
  const hintOf = (result: Awaited<ReturnType<typeof put>>) => result.error?.hint;

  async function history(id: string) {
    return listChanges(client, officeUserId, "office", id);
  }

  async function legacyPersonal(id: string) {
    await pool.query(
      "update public.applicant_profiles set gender = 'female', marital_status = 'Geschieden', country_of_birth = 'Atlantis' where applicant_id = $1",
      [id],
    );
  }

  describe("personal data (retired option values)", () => {
    test("A/F: an unchanged historical value, re-sent as is, does not block another correction and is not part of the event", async () => {
      const id = await applicant();
      await legacyPersonal(id);
      const result = await put(id, "personal", { last_name: "Neuer-Name" });
      expect(outcome(result).outcome).toBe("saved");
      expect(outcome(result).changed_fields).toEqual(["last_name"]);
      const stored = await currentSectionValues(pool, id, "personal");
      expect(stored).toMatchObject({ gender: "female", marital_status: "Geschieden", country_of_birth: "Atlantis", last_name: "Neuer-Name" });
      expect((await history(id))[0].fields.map((f) => f.field_key)).toEqual(["last_name"]);
    });

    test("B: one retired value -> another retired value is rejected", async () => {
      const id = await applicant();
      await legacyPersonal(id);
      expect(hintOf(await put(id, "personal", { gender: "male" }))).toBe("gender:invalid");
      expect(hintOf(await put(id, "personal", { marital_status: "Verwitwet" }))).toBe("marital_status:invalid");
      expect(hintOf(await put(id, "personal", { country_of_birth: "Atlantida" }))).toBe("country_of_birth:invalid");
      expect(await countEvents(pool, id)).toBe(0);
    });

    test("C: NULL -> retired/invalid value is rejected", async () => {
      const id = await applicant();
      await pool.query("update public.applicant_profiles set gender = null, marital_status = null, country_of_birth = null where applicant_id = $1", [id]);
      expect(hintOf(await put(id, "personal", { gender: "female" }))).toBe("gender:invalid");
      expect(hintOf(await put(id, "personal", { marital_status: "Geschieden" }))).toBe("marital_status:invalid");
      expect(hintOf(await put(id, "personal", { country_of_birth: "Atlantis" }))).toBe("country_of_birth:invalid");
      // staying NULL is not "changing" them: allowed
      expect(outcome(await put(id, "personal", { last_name: "Nur-Name" })).outcome).toBe("saved");
    });

    test("D: a valid current value -> a retired value is rejected", async () => {
      const id = await applicant();
      expect(hintOf(await put(id, "personal", { gender: "female" }))).toBe("gender:invalid");
      expect(hintOf(await put(id, "personal", { marital_status: "Geschieden" }))).toBe("marital_status:invalid");
      expect(await countEvents(pool, id)).toBe(0);
    });

    test("E: omitting a historical field neither clears it nor is accepted", async () => {
      const id = await applicant();
      await legacyPersonal(id);
      const result = await put(id, "personal", { last_name: "Auslassung" }, ["gender"]);
      expect(hintOf(result)).toBe("missing_key");
      expect((await currentSectionValues(pool, id, "personal")).gender).toBe("female");
      expect(await countEvents(pool, id)).toBe(0);
    });

    test("G: differently normalized equivalents are unchanged; anything that is really different is validated", async () => {
      const id = await applicant();
      await legacyPersonal(id);
      // surrounding whitespace is the same value
      expect(outcome(await put(id, "personal", { gender: "  female  ", last_name: "Leer" })).changed_fields).toEqual(["last_name"]);
      // a different case, a non-breaking space or a zero-width space is a different value -> validated -> rejected
      expect(hintOf(await put(id, "personal", { gender: "FEMALE" }))).toBe("gender:invalid");
      expect(hintOf(await put(id, "personal", { gender: "female " }))).toBe("gender:invalid");
      expect(hintOf(await put(id, "personal", { gender: "female​" }))).toBe("gender:invalid");
      // an empty string is NULL, i.e. a change away from the stored value
      expect(hintOf(await put(id, "personal", { gender: "" }))).toBe("gender:invalid");
    });

    test("H: one tolerated unchanged value plus one new invalid value rejects the WHOLE save", async () => {
      const id = await applicant();
      await legacyPersonal(id);
      const result = await put(id, "personal", { last_name: "Gut", first_name: "Böse123" });
      expect(hintOf(result)).toBe("first_name:invalid");
      const stored = await currentSectionValues(pool, id, "personal");
      expect(stored).toMatchObject({ last_name: "Testperson", first_name: "Anaïs", gender: "female" });
      expect(await countEvents(pool, id)).toBe(0);
    });
  });

  describe("employment (temporal and conditional rules)", () => {
    async function legacyEmployment(id: string) {
      await pool.query(
        `update public.applicant_profiles
         set desired_start_date = '2020-01-01',
             had_temp_agency_employment_18m = true, prior_agency_employer_name = 'Alt', prior_agency_client_name = 'Kunde',
             prior_agency_from = '2019-01-01', prior_agency_to = '2019-06-01'
         where applicant_id = $1`,
        [id],
      );
    }

    test("A/F: past start date and a drifted prior-agency period, re-sent unchanged, do not block an unrelated correction", async () => {
      const id = await applicant();
      await legacyEmployment(id);
      const result = await put(id, "employment", { current_employer_name: "Neu GmbH" });
      expect(outcome(result).changed_fields).toEqual(["current_employer_name"]);
      expect((await currentSectionValues(pool, id, "employment")).desired_start_date).toBe("2020-01-01");
    });

    test("changing only the START of a drifted period is allowed (the window concerns the end); changing the END or the order is not", async () => {
      const id = await applicant();
      await legacyEmployment(id);
      expect(outcome(await put(id, "employment", { prior_agency_from: "2018-06-01" })).changed_fields).toEqual(["prior_agency_from"]);
      expect(hintOf(await put(id, "employment", { prior_agency_to: "2019-07-01" }))).toBe("prior_agency_period:window");
      expect(hintOf(await put(id, "employment", { prior_agency_from: "2019-12-01" }))).toBe("prior_agency_period:invalid");
    });

    test("B/C/D: a new past start date is rejected whatever the old value was (valid, NULL or historical)", async () => {
      const id = await applicant();
      expect(hintOf(await put(id, "employment", { desired_start_date: "2001-01-01" }))).toBe("desired_start_date:past");
      await pool.query("update public.applicant_profiles set desired_start_date = null where applicant_id = $1", [id]);
      expect(hintOf(await put(id, "employment", { desired_start_date: "2001-01-01" }))).toBe("desired_start_date:past");
      await legacyEmployment(id);
      expect(hintOf(await put(id, "employment", { desired_start_date: "2021-01-01" }))).toBe("desired_start_date:past");
    });

    test("G: a date written with surrounding whitespace is the same date; another format is refused", async () => {
      const id = await applicant();
      await legacyEmployment(id);
      expect(outcome(await put(id, "employment", { desired_start_date: " 2020-01-01 ", current_employer_name: "Datum GmbH" })).changed_fields).toEqual(["current_employer_name"]);
      expect(hintOf(await put(id, "employment", { desired_start_date: "01.01.2020" }))).toBe("desired_start_date:type");
      expect(hintOf(await put(id, "employment", { desired_start_date: "2020-02-30" }))).toBe("desired_start_date:date");
    });

    test("I: stale historical values cannot be exploited to create a new invalid combination", async () => {
      const id = await applicant();
      // stale: a Nebenbeschäftigung with no type (legacy), an apprentice without company
      await pool.query(
        `update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = null,
           current_status = 'apprentice', apprenticeship_company_name = null, current_employer_name = null, current_employment_type = null
         where applicant_id = $1`,
        [id],
      );
      // untouched stale combinations do not block an unrelated field
      expect(outcome(await put(id, "employment", { desired_start_date: "2030-01-01" })).changed_fields).toEqual(["desired_start_date"]);
      // touching any part of the stale group re-judges the whole group
      expect(hintOf(await put(id, "employment", { secondary_employment_type: "mini_job" }))).toBe("secondary_employer_name:invalid");
      // an employer name without a type is cleaned away, never stored (no new inconsistent state)
      expect(outcome(await put(id, "employment", { secondary_employer_name: "X GmbH" })).outcome).toBe("no_change");
      expect((await currentSectionValues(pool, id, "employment")).secondary_employer_name).toBeNull();
      expect(hintOf(await put(id, "employment", { current_status: "employed" }))).toBe("current_employer_name:invalid");
      expect(hintOf(await put(id, "employment", { current_status: "other" }))).toBe("other_current_status:invalid");
      // re-sending the missing company as empty is "unchanged": tolerated, nothing written
      expect(outcome(await put(id, "employment", { apprenticeship_company_name: "" })).outcome).toBe("no_change");
      // a retired value (full_time Nebenbeschäftigung) cannot be newly chosen
      expect(
        hintOf(await put(id, "employment", { secondary_employment_type: "full_time", secondary_employer_name: "Voll GmbH" })),
      ).toBe("secondary_employment_type:invalid");
    });

    test("I: a historical full_time Nebenbeschäftigung stays while unrelated fields change, but cannot be re-selected after being left", async () => {
      const id = await applicant();
      await pool.query(
        `update public.applicant_profiles set has_secondary_employment = true, secondary_employment_type = 'full_time', secondary_employer_name = 'Alt GmbH' where applicant_id = $1`,
        [id],
      );
      expect(outcome(await put(id, "employment", { current_employer_name: "Anders GmbH" })).changed_fields).toEqual(["current_employer_name"]);
      expect(outcome(await put(id, "employment", { secondary_employment_type: "part_time" })).changed_fields).toEqual(["secondary_employment_type"]);
      expect(hintOf(await put(id, "employment", { secondary_employment_type: "full_time" }))).toBe("secondary_employment_type:invalid");
    });

    test("K: short-term year handling never accepts a year from the payload and never rewrites a historical year", async () => {
      const id = await applicant();
      const year = (await pool.query("select short_term_employment_year as y from public.applicant_profiles where applicant_id = $1", [id])).rows[0].y;
      // a year key is not part of the section
      const withYear = await callStaffUpdate(client, {
        actorUserId: officeUserId, role: "office", applicantId: id, section: "employment",
        values: { ...(await currentSectionValues(pool, id, "employment")), short_term_employment_year: 1999 },
        version: (await getEditState(client, officeUserId, "office", id)).version,
      });
      expect(hintOf(withYear)).toBe("unknown_key");

      // legacy NULL stays NULL while the question stays unanswered
      await pool.query(
        "update public.applicant_profiles set had_short_term_employment_this_year = null, short_term_employment_days = null, short_term_employment_year = null where applicant_id = $1",
        [id],
      );
      expect(outcome(await put(id, "employment", { current_employer_name: "Jahr GmbH" })).outcome).toBe("saved");
      expect((await pool.query("select short_term_employment_year as y from public.applicant_profiles where applicant_id = $1", [id])).rows[0].y).toBeNull();
      // answering it now stamps the CURRENT Berlin year, never an older or arbitrary one
      expect(outcome(await put(id, "employment", { had_short_term_employment_this_year: false })).outcome).toBe("saved");
      expect((await pool.query("select short_term_employment_year as y from public.applicant_profiles where applicant_id = $1", [id])).rows[0].y).toBe(year);

      // an answer given for an older year keeps that year when its details are corrected
      await pool.query(
        "update public.applicant_profiles set had_short_term_employment_this_year = true, short_term_employment_days = 5, short_term_employment_year = 2024 where applicant_id = $1",
        [id],
      );
      expect(outcome(await put(id, "employment", { short_term_employment_days: 9 })).changed_fields).toEqual(["short_term_employment_days"]);
      expect((await pool.query("select short_term_employment_year as y, short_term_employment_days as d from public.applicant_profiles where applicant_id = $1", [id])).rows[0]).toEqual({ y: 2024, d: 9 });
      // an answered question cannot be blanked
      expect(hintOf(await put(id, "employment", { had_short_term_employment_this_year: null }))).toBe("had_short_term_employment_this_year:invalid");
    });

    test("JSON null, empty string and missing value are the same for an unanswered question; a string 'null' is a real (different) text", async () => {
      const id = await applicant();
      await pool.query("update public.applicant_profiles set had_temp_agency_employment_18m = null where applicant_id = $1", [id]);
      expect(outcome(await put(id, "employment", { had_temp_agency_employment_18m: null })).outcome).toBe("no_change");
      const textual = await put(id, "address", { address_addition: "null" });
      expect(outcome(textual).changed_fields).toEqual(["address_addition"]);
      const emptyString = await put(id, "address", { address_addition: "" });
      expect(outcome(emptyString).changed_fields).toEqual(["address_addition"]);
    });
  });

  describe("bank, tax and insurance (normalization)", () => {
    test("G (BANK-01): the bank section is never tolerated when invalid — an unchanged invalid IBAN (any spelling) is refused until corrected; other sections are unaffected", async () => {
      const id = await applicant();
      await pool.query("update public.applicant_profiles set iban = 'DE89370400440532013001' where applicant_id = $1", [id]);
      // Before BANK-01 this re-send was tolerated as "unchanged"; saving the bank section now re-judges it.
      expect(hintOf(await put(id, "bank", { iban: "de89 3704 0044 0532 0130 01", account_holder: "Neuer Halter" }))).toBe("iban:invalid");
      expect((await currentSectionValues(pool, id, "bank")).iban).toBe("DE89370400440532013001");
      expect(hintOf(await put(id, "bank", { iban: "DE89370400440532013002" }))).toBe("iban:invalid");
      expect(hintOf(await put(id, "bank", { iban: "" }))).toBe("iban:invalid");
      // a correction in another section is not blocked by the legacy-invalid IBAN
      expect(outcome(await put(id, "tax", { tax_id: "86095742719" })).outcome).toBe("saved");
      // and a valid IBAN fixes it
      expect(outcome(await put(id, "bank", { iban: "DE89370400440532013000" })).changed_fields).toEqual(["iban"]);
    });

    test("B/C/D: Steuer-ID and SSN follow the same rule (unchanged tolerated, new invalid rejected, NULL -> invalid rejected)", async () => {
      const id = await applicant();
      await pool.query("update public.applicant_profiles set tax_id = '12345678901', social_security_number = '15070649C104' where applicant_id = $1", [id]);
      expect(outcome(await put(id, "tax", { tax_id: "123 4567 8901" })).outcome).toBe("no_change");
      expect(outcome(await put(id, "insurance", { social_security_number: "15070649c104", provider_name: "TK" })).changed_fields).toEqual(["provider_name"]);
      expect(hintOf(await put(id, "tax", { tax_id: "12345678902" }))).toBe("tax_id:invalid");
      expect(hintOf(await put(id, "insurance", { social_security_number: "15070649C105" }))).toBe("social_security_number:invalid");
      await pool.query("update public.applicant_profiles set tax_id = null, social_security_number = null where applicant_id = $1", [id]);
      expect(hintOf(await put(id, "tax", { tax_id: "12345678901" }))).toBe("tax_id:invalid");
      expect(hintOf(await put(id, "insurance", { social_security_number: "15070649C104" }))).toBe("social_security_number:invalid");
    });

    test("an unchanged invalid provider / insurance enum cannot be swapped for another invalid one", async () => {
      const id = await applicant();
      expect(hintOf(await put(id, "insurance", { insurance_type: "dental" }))).toBe("insurance_type:invalid");
      expect(hintOf(await put(id, "insurance", { insurance_status: "FAMILY" }))).toBe("insurance_status:invalid");
    });
  });

  describe("residence / permits", () => {
    test("J: the tolerance cannot make the section applicable to an EU or undetermined applicant", async () => {
      const eu = await applicant({ eu: true });
      expect(hintOf(await put(eu, "residence", {}))).toBe("section_not_applicable");
      expect(hintOf(await put(eu, "residence", { residence_permit_valid_until: "2031-01-01" }))).toBe("section_not_applicable");
      await pool.query("update public.applicant_profiles set is_eu_citizen = null where applicant_id = $1", [eu]);
      expect(hintOf(await put(eu, "residence", {}))).toBe("section_not_applicable");
    });

    test("J: for a non-EU applicant only valid calendar dates are accepted; unchanged stored dates are not re-judged", async () => {
      const id = await applicant({ eu: false });
      expect(hintOf(await put(id, "residence", { residence_permit_valid_until: "2031-02-30" }))).toBe("residence_permit_valid_until:date");
      expect(hintOf(await put(id, "residence", { work_permit_valid_until: "morgen" }))).toBe("work_permit_valid_until:type");
      expect(outcome(await put(id, "residence", { work_permit_valid_until: "2031-03-03" })).changed_fields).toEqual(["work_permit_valid_until"]);
      expect(outcome(await put(id, "residence", {})).outcome).toBe("no_change");
      expect(outcome(await put(id, "residence", { work_permit_valid_until: null })).changed_fields).toEqual(["work_permit_valid_until"]);
    });
  });
});
