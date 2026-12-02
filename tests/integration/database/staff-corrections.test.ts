import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import {
  deleteTestOfficeUser,
  ensureTestOfficeUser,
  generateSyntheticOfficeEmail,
} from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  acquireClaim,
  callStaffUpdate,
  countEvents,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  finalizeClaim,
  getEditState,
  listChanges,
  markExportReady,
  saveSection,
  type StaffUpdateResult,
} from "../../helpers/staff-edit-fixtures";

// Staff Bearbeiten (supabase/migrations/20261022090000_staff_applicant_corrections.sql):
// role handover, validation, audit events, sensitive-value redaction.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// Synthetic, checksum-valid identifiers (never real data).
const IBAN_A = "DE89370400440532013000";
const IBAN_B = "DE02120300000000202051";
const TAX_ID_A = "86095742719";
const TAX_ID_B = "47036892816";
const SSN_A = "15070649C103";

describe.skipIf(!hasIsolatedTestEnvironment)("Staff Bearbeiten — database layer", { timeout: 120_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const otherOfficeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  let office: { userId: string; role: "office" };
  let otherBranchOffice: { userId: string; role: "office" };
  let lohn: { userId: string; role: "lohn" };

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    const o = await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" });
    office = { userId: o.userId, role: "office" };
    const o2 = await ensureTestOfficeUser(client, {
      email: otherOfficeEmail,
      password: "Test-Password-1!",
      fullName: "Other Branch",
      branch: "Hannover",
    });
    otherBranchOffice = { userId: o2.userId, role: "office" };
    const l = await ensureTestLohnUser(client, { email: lohnEmail, password: "Lohn-Test-Password-1!", fullName: "Lena Lohn" });
    lohn = { userId: l.userId, role: "lohn" };
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestOfficeUser(client, otherOfficeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await pool.end();
  });

  const submitted = (options: { eu?: boolean; link?: boolean } = {}) => createSubmittedApplicant(client, tracker, options);

  // -------------------------------------------------------------------
  // Authorization
  // -------------------------------------------------------------------
  describe("authorization", () => {
    test("Office edits an eligible submitted, not exported applicant", async () => {
      const id = await submitted();
      const result = await saveSection(client, office, id, "address", { street: "Neue Straße" }, pool);
      expect(result.outcome).toBe("saved");
      expect(result.changed_fields).toEqual(["street"]);
      const values = await currentSectionValues(pool, id, "address");
      expect(values.street).toBe("Neue Straße");
    });

    test("Office cannot edit an in_progress applicant (blocked, nothing written)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      // The applicant has chosen a branch (step 1), which puts them in Office's population.
      expectRpcSuccess(await saveValidPersonalData(client, applicantId));
      const state = await getEditState(client, office.userId, "office", applicantId);
      expect(state.can_edit).toBe(false);
      expect(state.block_reason).toBe("not_submitted");
      const rows = expectRpcSuccess(
        await callStaffUpdate(client, {
          actorUserId: office.userId,
          role: "office",
          applicantId,
          section: "address",
          values: {
            street: "X", house_number: "1", address_addition: null, postal_code: "10115",
            city: "Berlin", country: "Deutschland", contact_phone: "+49 1",
          },
          version: state.version,
        }),
      ) as StaffUpdateResult[];
      expect(rows[0].outcome).toBe("blocked");
      expect(rows[0].block_reason).toBe("not_submitted");
      expect(await countEvents(pool, applicantId)).toBe(0);
    });

    test("Office of another branch gets not-found, indistinguishable from a missing applicant", async () => {
      const id = await submitted();
      const wrongBranch = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: otherBranchOffice.userId,
        p_actor_role: "office",
        p_applicant_id: id,
      });
      const missing = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: office.userId,
        p_actor_role: "office",
        p_applicant_id: randomUUID(),
      });
      expectRpcError(wrongBranch, "P0002");
      expectRpcError(missing, "P0002");
      expect(wrongBranch.error?.message.replace(id, "X")).toBe(missing.error?.message.replace(/[0-9a-f-]{36}/, "X"));
    });

    test("Lohn cannot edit (or even see) a pre-export applicant", async () => {
      const id = await submitted();
      const result = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: lohn.userId,
        p_actor_role: "lohn",
        p_applicant_id: id,
      });
      expectRpcError(result, "P0002");
      const list = await client.rpc("staff_list_applicant_changes", {
        p_actor_user_id: lohn.userId,
        p_actor_role: "lohn",
        p_applicant_id: id,
      });
      expectRpcError(list, "P0002");
    });

    test("Lohn edits an exported applicant", async () => {
      const id = await submitted();
      await exportApplicant(client, id, office.userId);
      const result = await saveSection(client, lohn, id, "personal", { last_name: "Lohnkorrektur" }, pool);
      expect(result.outcome).toBe("saved");
      const [event] = await listChanges(client, lohn.userId, "lohn", id);
      expect(event.actor_role).toBe("lohn");
    });

    test("a user who is not in the table of the stated role is refused (42501), roles are not interchangeable", async () => {
      const id = await submitted();
      const stranger = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: randomUUID(),
        p_actor_role: "office",
        p_applicant_id: id,
      });
      expectRpcError(stranger, "42501");
      const officeAsLohn = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: office.userId,
        p_actor_role: "lohn",
        p_applicant_id: id,
      });
      expectRpcError(officeAsLohn, "42501");
      const lohnAsOffice = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: lohn.userId,
        p_actor_role: "office",
        p_applicant_id: id,
      });
      expectRpcError(lohnAsOffice, "42501");
      const badRole = await client.rpc("staff_get_applicant_edit_state", {
        p_actor_user_id: office.userId,
        p_actor_role: "admin",
        p_applicant_id: id,
      });
      expectRpcError(badRole, "P0004");
    });

    test("a suppressed applicant is not editable", async () => {
      const id = await submitted();
      await pool.query("insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_by) values ($1, $2)", [
        id,
        office.userId,
      ]);
      const state = await getEditState(client, office.userId, "office", id);
      expect(state.can_edit).toBe(false);
      expect(state.block_reason).toBe("suppressed");
    });
  });

  // -------------------------------------------------------------------
  // Role handover
  // -------------------------------------------------------------------
  describe("role handover", () => {
    test("every pre-export workflow state keeps Office editable", async () => {
      const id = await submitted();
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: id,
          p_target_status: "missing_info_requested",
          p_office_user_id: office.userId,
          p_clarification_reason: "Bitte prüfen",
          p_office_branch: "Mannheim",
        }),
      );
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
      expectRpcSuccess(
        await client.rpc("office_transition_applicant_workflow", {
          p_applicant_id: id,
          p_target_status: "supplied",
          p_office_user_id: office.userId,
          p_office_branch: "Mannheim",
        }),
      );
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
      await markExportReady(client, id, office.userId);
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
    });

    test("a failed full export does not lock Office", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      await finalizeClaim(client, await acquireClaim(client, id, office.userId), "failed", "zvoove_write_failed");
      const state = await getEditState(client, office.userId, "office", id);
      expect(state.can_edit).toBe(true);
      await expect(getEditState(client, lohn.userId, "lohn", id)).rejects.toThrow();
    });

    test("verification_failed does not lock Office", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      await finalizeClaim(client, await acquireClaim(client, id, office.userId), "verification_failed");
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
    });

    test("a live claim temporarily blocks Office; releasing it by a failure re-enables editing", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      const token = await acquireClaim(client, id, office.userId);
      let state = await getEditState(client, office.userId, "office", id);
      expect(state).toMatchObject({ can_edit: false, block_reason: "export_in_progress" });
      await finalizeClaim(client, token, "failed", "zvoove_write_failed");
      state = await getEditState(client, office.userId, "office", id);
      expect(state.can_edit).toBe(true);
    });

    test("a stale claim is refused and NOT touched by the edit", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      await acquireClaim(client, id, office.userId);
      await pool.query(
        "update public.zvoove_links set export_claimed_at = now() - interval '10 minutes' where applicant_id = $1",
        [id],
      );
      const state = await getEditState(client, office.userId, "office", id);
      expect(state).toMatchObject({ can_edit: false, block_reason: "export_claim_stale" });
      const before = await pool.query(
        "select export_claim_token::text as token from public.zvoove_links where applicant_id = $1",
        [id],
      );
      const result = await saveSection(client, office, id, "address", { street: "Blockiert" }, pool);
      expect(result).toMatchObject({ outcome: "blocked", block_reason: "export_claim_stale" });
      const after = await pool.query(
        "select export_claim_token::text as token from public.zvoove_links where applicant_id = $1",
        [id],
      );
      expect(after.rows[0].token).toBe(before.rows[0].token);
      const attempts = await pool.query(
        "select status from public.applicant_zvoove_export_attempts where applicant_id = $1",
        [id],
      );
      expect(attempts.rows).toEqual([{ status: "pending" }]);
    });

    test.each(["success", "already_current", "partial_success"] as const)(
      "%s locks Office and hands the applicant to Lohn",
      async (status) => {
        const id = await submitted();
        await exportApplicant(client, id, office.userId, status);
        const officeState = await getEditState(client, office.userId, "office", id);
        expect(officeState).toMatchObject({ can_edit: false, block_reason: "exported_locked" });
        const officeSave = await saveSection(client, office, id, "address", { street: "Zu spät" }, pool);
        expect(officeSave).toMatchObject({ outcome: "blocked", block_reason: "exported_locked" });
        const lohnState = await getEditState(client, lohn.userId, "lohn", id);
        expect(lohnState.can_edit).toBe(true);
        expect(await countEvents(pool, id)).toBe(0);
      },
    );

    test("documents_only attempts never change ownership; a later failed one does not reopen Office", async () => {
      const id = await submitted();
      await exportApplicant(client, id, office.userId);
      const token = await acquireClaim(client, id, office.userId, "documents_only");
      // while a documents_only claim is live: Office still locked, Lohn still editable
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(false);
      expect((await getEditState(client, lohn.userId, "lohn", id)).can_edit).toBe(true);
      await finalizeClaim(client, token, "failed", "zvoove_write_failed");
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(false);
      expect((await getEditState(client, lohn.userId, "lohn", id)).can_edit).toBe(true);
    });

    test("ZIP/XLSX download history is not a handover", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      expectRpcSuccess(
        await client.rpc("office_record_applicant_export", {
          p_applicant_id: id,
          p_office_user_id: office.userId,
          p_generated_filename: "test.zip",
          p_office_branch: "Mannheim",
        }),
      );
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
    });

    test("a successful full attempt without an exported workflow keeps Office blocked (anomaly) and hides it from Lohn", async () => {
      const id = await submitted();
      await markExportReady(client, id, office.userId);
      await pool.query(
        `insert into public.applicant_zvoove_export_attempts (applicant_id, personalnummer, status, scope, resolved_at)
         select applicant_id, personalnummer, 'success', 'full', now() from public.zvoove_links where applicant_id = $1`,
        [id],
      );
      const state = await getEditState(client, office.userId, "office", id);
      expect(state).toMatchObject({ can_edit: false, block_reason: "handover_anomaly" });
      expectRpcError(
        await client.rpc("staff_get_applicant_edit_state", {
          p_actor_user_id: lohn.userId,
          p_actor_role: "lohn",
          p_applicant_id: id,
        }),
        "P0002",
      );
    });

    test("an applicant without a Zvoove link is editable by Office until a workflow export", async () => {
      const id = await submitted({ link: false });
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
      const result = await saveSection(client, office, id, "address", { city: "Mannheim" }, pool);
      expect(result.outcome).toBe("saved");
    });
  });

  // -------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------
  describe("validation and allow-list", () => {
    async function expectInvalid(
      id: string,
      section: Parameters<typeof saveSection>[3],
      overrides: Record<string, unknown>,
      hint: string,
    ) {
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, section);
      const result = await callStaffUpdate(client, {
        actorUserId: office.userId,
        role: "office",
        applicantId: id,
        section,
        values: { ...current, ...overrides },
        version: state.version,
      });
      const error = expectRpcError(result, "P0004");
      expect(error.hint).toBe(hint);
      expect(await countEvents(pool, id)).toBe(0);
    }

    test("valid edits in every section", async () => {
      const id = await submitted({ eu: false });
      expect((await saveSection(client, office, id, "personal", { first_name: "Jean-Luc", gender: "Divers" }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "address", { postal_code: "10117", city: "Berlin-Mitte" }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "employment", { current_employer_name: "Neue GmbH" }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "bank", { iban: IBAN_B, account_holder: "Erika Muster" }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "tax", { tax_id: TAX_ID_A }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "insurance", { provider_name: "TK", social_security_number: SSN_A }, pool)).outcome).toBe("saved");
      expect((await saveSection(client, office, id, "residence", { work_permit_valid_until: "2031-03-03" }, pool)).outcome).toBe("saved");
      expect(await countEvents(pool, id)).toBe(7);
    });

    test("personal data rules", async () => {
      const id = await submitted();
      await expectInvalid(id, "personal", { first_name: "Max123" }, "first_name:invalid");
      await expectInvalid(id, "personal", { last_name: "Muster<script>" }, "last_name:invalid");
      await expectInvalid(id, "personal", { first_name: "" }, "first_name:invalid");
      await expectInvalid(id, "personal", { first_name: "A".repeat(101) }, "first_name:invalid");
      await expectInvalid(id, "personal", { date_of_birth: "2999-01-01" }, "date_of_birth:invalid");
      await expectInvalid(id, "personal", { date_of_birth: "2020-01-01" }, "date_of_birth:invalid");
      await expectInvalid(id, "personal", { date_of_birth: "2020-02-30" }, "date_of_birth:date");
      await expectInvalid(id, "personal", { date_of_birth: "15.05.1990" }, "date_of_birth:type");
      await expectInvalid(id, "personal", { gender: "Alien" }, "gender:invalid");
      await expectInvalid(id, "personal", { marital_status: "Geschieden" }, "marital_status:invalid");
      await expectInvalid(id, "personal", { salutation: "Dr." }, "salutation:invalid");
      await expectInvalid(id, "personal", { country_of_birth: "Atlantis" }, "country_of_birth:invalid");
      await expectInvalid(id, "personal", { place_of_birth: null }, "place_of_birth:invalid");
    });

    test("address rules (phone, postal code, country)", async () => {
      const id = await submitted();
      await expectInvalid(id, "address", { contact_phone: "abc" }, "contact_phone:invalid");
      await expectInvalid(id, "address", { postal_code: "1011" }, "postal_code:invalid");
      await expectInvalid(id, "address", { postal_code: "ABCDE" }, "postal_code:invalid");
      await expectInvalid(id, "address", { country: "Atlantis" }, "country:invalid");
      await expectInvalid(id, "address", { street: "" }, "street:invalid");
      await expectInvalid(id, "address", { house_number: "1".repeat(21) }, "house_number:invalid");
      // a non-German address may use another postal-code shape
      const ok = await saveSection(client, office, id, "address", { country: "Österreich", postal_code: "1010" }, pool);
      expect(ok.outcome).toBe("saved");
    });

    test("bank, Steuer-ID and SSN rules", async () => {
      const id = await submitted();
      await expectInvalid(id, "bank", { iban: "DE89370400440532013001" }, "iban:invalid");
      await expectInvalid(id, "bank", { iban: "" }, "iban:invalid");
      await expectInvalid(id, "bank", { account_holder: "" }, "account_holder:invalid");
      await expectInvalid(id, "tax", { tax_id: "12345678901" }, "tax_id:invalid");
      await expectInvalid(id, "tax", { tax_id: "123" }, "tax_id:invalid");
      await expectInvalid(id, "insurance", { social_security_number: "15070649C104" }, "social_security_number:invalid");
      await expectInvalid(id, "insurance", { insurance_type: "dental" }, "insurance_type:invalid");
      await expectInvalid(id, "insurance", { provider_name: "" }, "provider_name:invalid");
    });

    test("IBAN is normalized (spaces, case) before it is compared and stored", async () => {
      const id = await submitted();
      const result = await saveSection(client, office, id, "bank", { iban: "de02 1203 0000 0000 2020 51" }, pool);
      expect(result.outcome).toBe("saved");
      expect((await currentSectionValues(pool, id, "bank")).iban).toBe(IBAN_B);
      // same IBAN again, differently formatted: no effective change
      const again = await saveSection(client, office, id, "bank", { iban: "DE02120300000000202051" }, pool);
      expect(again.outcome).toBe("no_change");
    });

    test("clearing an optional Steuer-ID is allowed", async () => {
      const id = await submitted();
      expect((await saveSection(client, office, id, "tax", { tax_id: TAX_ID_A }, pool)).outcome).toBe("saved");
      const cleared = await saveSection(client, office, id, "tax", { tax_id: null }, pool);
      expect(cleared.outcome).toBe("saved");
      expect((await currentSectionValues(pool, id, "tax")).tax_id).toBeNull();
    });

    test("employment conditional rules and stale-value clearing", async () => {
      const id = await submitted();
      await expectInvalid(id, "employment", { current_status: "other", other_current_status: null }, "other_current_status:invalid");
      await expectInvalid(id, "employment", { current_status: "apprentice", apprenticeship_company_name: null }, "apprenticeship_company_name:invalid");
      await expectInvalid(id, "employment", { current_employer_name: null }, "current_employer_name:invalid");
      await expectInvalid(id, "employment", { current_employment_type: "contract" }, "current_employment_type:invalid");
      await expectInvalid(
        id,
        "employment",
        { has_secondary_employment: true, secondary_employment_type: null },
        "secondary_employment_type:invalid",
      );
      await expectInvalid(
        id,
        "employment",
        { has_secondary_employment: true, secondary_employment_type: "full_time", secondary_employer_name: "X" },
        "secondary_employment_type:invalid",
      );
      await expectInvalid(
        id,
        "employment",
        { has_secondary_employment: true, secondary_employment_type: "mini_job", secondary_employer_name: null },
        "secondary_employer_name:invalid",
      );
      await expectInvalid(
        id,
        "employment",
        { had_temp_agency_employment_18m: true, prior_agency_employer_name: "A", prior_agency_client_name: "B", prior_agency_from: "2020-01-01", prior_agency_to: "2020-06-01" },
        "prior_agency_period:window",
      );
      await expectInvalid(
        id,
        "employment",
        { had_temp_agency_employment_18m: true, prior_agency_employer_name: "A", prior_agency_client_name: "B", prior_agency_from: "2026-06-01", prior_agency_to: "2026-01-01" },
        "prior_agency_period:invalid",
      );
      await expectInvalid(
        id,
        "employment",
        { had_short_term_employment_this_year: true, short_term_employment_days: 400 },
        "short_term_employment_days:invalid",
      );
      await expectInvalid(id, "employment", { desired_start_date: "2001-01-01" }, "desired_start_date:past");

      // status change employed -> job_seeking clears the employer data
      const result = await saveSection(client, office, id, "employment", { current_status: "job_seeking" }, pool);
      expect(result.changed_fields).toEqual(expect.arrayContaining(["current_status", "current_employer_name", "current_employment_type"]));
      const values = await currentSectionValues(pool, id, "employment");
      expect(values.current_employer_name).toBeNull();
      expect(values.current_employment_type).toBeNull();
    });

    test("short-term answer keeps the stored calendar year; a year is never taken from the payload", async () => {
      const id = await submitted();
      await pool.query("update public.applicant_profiles set short_term_employment_year = 2025 where applicant_id = $1", [id]);
      const result = await saveSection(
        client,
        office,
        id,
        "employment",
        { had_short_term_employment_this_year: true, short_term_employment_days: 30 },
        pool,
      );
      expect(result.outcome).toBe("saved");
      const row = await pool.query("select short_term_employment_year from public.applicant_profiles where applicant_id = $1", [id]);
      expect(row.rows[0].short_term_employment_year).toBe(2025);
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, "employment");
      const withYear = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "employment",
        values: { ...current, short_term_employment_year: 2030 }, version: state.version,
      });
      expect(expectRpcError(withYear, "P0004").hint).toBe("unknown_key");
    });

    test("permit dates apply only to a stored non-EU applicant", async () => {
      const eu = await submitted({ eu: true });
      const state = await getEditState(client, office.userId, "office", eu);
      const rejected = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: eu, section: "residence",
        values: { residence_permit_valid_until: "2031-01-01", work_permit_valid_until: null }, version: state.version,
      });
      expect(expectRpcError(rejected, "P0004").hint).toBe("section_not_applicable");
      const nonEu = await submitted({ eu: false });
      expect((await saveSection(client, office, nonEu, "residence", { residence_permit_valid_until: "2031-01-01" }, pool)).outcome).toBe("saved");
    });

    test("nationality, is_eu_citizen, branch, email, system and token keys are rejected, never ignored", async () => {
      const id = await submitted();
      const state = await getEditState(client, office.userId, "office", id);
      const personal = await currentSectionValues(pool, id, "personal");
      for (const key of [
        "nationality", "is_eu_citizen", "branch", "email", "status", "current_step", "applicant_id",
        "resume_token_hash", "information_correct", "declarations_confirmed_at", "weekly_hours",
        "preferred_employment_type", "employment_priority", "submitted_at", "phone", "updated_at",
        "'; drop table x; --",
      ]) {
        const result = await callStaffUpdate(client, {
          actorUserId: office.userId, role: "office", applicantId: id, section: "personal",
          values: { ...personal, [key]: "x" }, version: state.version,
        });
        expect(expectRpcError(result, "P0004").hint, key).toBe("unknown_key");
      }
      const missing = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "personal",
        values: { first_name: "Only" }, version: state.version,
      });
      expect(expectRpcError(missing, "P0004").hint).toBe("missing_key");
      const unknownSection = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "applicants",
        values: {}, version: state.version,
      });
      expect(expectRpcError(unknownSection, "P0004").hint).toBe("unknown_section");
      // a nested/array payload is not an object
      const arrayPayload = await client.rpc("staff_update_applicant_profile", {
        p_actor_user_id: office.userId, p_actor_role: "office", p_applicant_id: id,
        p_section: "personal", p_values: [], p_expected_version: state.version,
      });
      expectRpcError(arrayPayload, "P0004");
      const wrongType = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "personal",
        values: { ...personal, first_name: 42 }, version: state.version,
      });
      expect(expectRpcError(wrongType, "P0004").hint).toBe("first_name:type");
      expect(await countEvents(pool, id)).toBe(0);
      const stored = await pool.query(
        "select first_name, nationality, is_eu_citizen, branch from public.applicant_profiles where applicant_id = $1",
        [id],
      );
      expect(stored.rows[0]).toMatchObject({ first_name: "Anaïs", nationality: "Deutschland", is_eu_citizen: true, branch: "Mannheim" });
    });

    test("an unchanged historical value does not block a correction of another field", async () => {
      const id = await submitted();
      // historical drift: a past start date, a legacy marital value, a prior-agency period out of the window
      await pool.query(
        `update public.applicant_profiles
         set desired_start_date = '2020-01-01', marital_status = 'Geschieden', gender = 'female',
             had_temp_agency_employment_18m = true, prior_agency_employer_name = 'Alt', prior_agency_client_name = 'Kunde',
             prior_agency_from = '2019-01-01', prior_agency_to = '2019-06-01'
         where applicant_id = $1`,
        [id],
      );
      expect((await saveSection(client, office, id, "personal", { last_name: "Neuer-Name" }, pool)).outcome).toBe("saved");
      const employment = await saveSection(client, office, id, "employment", { current_employer_name: "Geändert GmbH" }, pool);
      expect(employment.outcome).toBe("saved");
      expect(employment.changed_fields).toEqual(["current_employer_name"]);
      const values = await currentSectionValues(pool, id, "personal");
      expect(values.marital_status).toBe("Geschieden");
      expect(values.gender).toBe("female");
      // ... but introducing the same invalid value is refused
      await expectInvalidAfterDrift(id);
    });

    async function expectInvalidAfterDrift(id: string) {
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, "personal");
      const result = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "personal",
        values: { ...current, marital_status: "Witwe" }, version: state.version,
      });
      expect(expectRpcError(result, "P0004").hint).toBe("marital_status:invalid");
    }

    test("an unanswered historical Vorbeschäftigung/Kurzfristig (NULL) stays NULL when untouched", async () => {
      const id = await submitted();
      await pool.query(
        `update public.applicant_profiles
         set had_temp_agency_employment_18m = null, had_short_term_employment_this_year = null,
             short_term_employment_year = null, short_term_employment_days = null
         where applicant_id = $1`,
        [id],
      );
      const result = await saveSection(client, office, id, "employment", { current_employer_name: "Nur Name" }, pool);
      expect(result.outcome).toBe("saved");
      const row = await pool.query(
        "select had_temp_agency_employment_18m, had_short_term_employment_this_year, short_term_employment_year from public.applicant_profiles where applicant_id = $1",
        [id],
      );
      expect(row.rows[0]).toEqual({
        had_temp_agency_employment_18m: null,
        had_short_term_employment_this_year: null,
        short_term_employment_year: null,
      });
    });
  });

  // -------------------------------------------------------------------
  // Audit
  // -------------------------------------------------------------------
  describe("Änderungsverlauf events", () => {
    test("several changed fields of one save form ONE event; unchanged fields are not listed", async () => {
      const id = await submitted();
      const result = await saveSection(
        client, office, id, "address",
        { street: "Alte Straße 20", postal_code: "67549", city: "Worms" },
        pool,
      );
      expect(result.outcome).toBe("saved");
      expect(result.changed_fields).toEqual(["street", "postal_code", "city"]);
      expect(await countEvents(pool, id)).toBe(1);
      const [event] = await listChanges(client, office.userId, "office", id);
      expect(event.fields.map((f) => f.field_key)).toEqual(["street", "postal_code", "city"]);
      expect(event.fields[0]).toMatchObject({ previous_value: "Musterstraße", new_value: "Alte Straße 20", redaction: "none" });
      expect(event.fields[1]).toMatchObject({ previous_value: "10115", new_value: "67549" });
    });

    test("actor id, role, name snapshot and timestamp are recorded from the verified actor", async () => {
      const id = await submitted();
      const before = Date.now();
      await saveSection(client, office, id, "personal", { last_name: "Neu" }, pool);
      const row = await pool.query(
        "select actor_user_id, actor_role, actor_name, schema_version, created_at from public.applicant_change_events where applicant_id = $1",
        [id],
      );
      expect(row.rows[0].actor_user_id).toBe(office.userId);
      expect(row.rows[0].actor_role).toBe("office");
      expect(row.rows[0].actor_name).toBe("Olga Office");
      expect(row.rows[0].schema_version).toBe(1);
      expect(Math.abs((row.rows[0].created_at as Date).getTime() - before)).toBeLessThan(60_000);
    });

    test("null -> value and value -> null are recorded as such", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "address", { address_addition: "Hinterhaus" }, pool);
      await saveSection(client, office, id, "address", { address_addition: null }, pool);
      const events = await listChanges(client, office.userId, "office", id);
      expect(events).toHaveLength(2);
      expect(events[0].fields[0]).toMatchObject({ field_key: "address_addition", previous_value: "Hinterhaus", new_value: null });
      expect(events[1].fields[0]).toMatchObject({ field_key: "address_addition", previous_value: null, new_value: "Hinterhaus" });
    });

    test("no event for: no-op, validation failure, authorization failure, conflict, block", async () => {
      const id = await submitted();
      expect((await saveSection(client, office, id, "address", {}, pool)).outcome).toBe("no_change");
      const state = await getEditState(client, office.userId, "office", id);
      const current = await currentSectionValues(pool, id, "address");
      expectRpcError(
        await callStaffUpdate(client, {
          actorUserId: office.userId, role: "office", applicantId: id, section: "address",
          values: { ...current, contact_phone: "bad" }, version: state.version,
        }),
        "P0004",
      );
      expectRpcError(
        await callStaffUpdate(client, {
          actorUserId: lohn.userId, role: "lohn", applicantId: id, section: "address",
          values: { ...current, city: "Nope" }, version: state.version,
        }),
        "P0002",
      );
      const stale = expectRpcSuccess(
        await callStaffUpdate(client, {
          actorUserId: office.userId, role: "office", applicantId: id, section: "address",
          values: { ...current, city: "Nope" }, version: "2000-01-01T00:00:00+00:00",
        }),
      ) as StaffUpdateResult[];
      expect(stale[0].outcome).toBe("conflict");
      expect(await countEvents(pool, id)).toBe(0);
      expect((await currentSectionValues(pool, id, "address")).city).toBe("Berlin");
    });

    test("history is ordered newest first and mixes Office and Lohn events of the same applicant", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "address", { street: "Bahnhofstraße 14" }, pool);
      await exportApplicant(client, id, office.userId);
      await saveSection(client, lohn, id, "bank", { iban: IBAN_B }, pool);
      const asLohn = await listChanges(client, lohn.userId, "lohn", id);
      const asOffice = await listChanges(client, office.userId, "office", id);
      expect(asLohn.map((e) => e.actor_role)).toEqual(["lohn", "office"]);
      expect(asOffice.map((e) => e.event_id)).toEqual(asLohn.map((e) => e.event_id));
      expect(asLohn[0].actor_name).toBe("Lena Lohn");
      expect(asLohn[1].actor_name).toBe("Olga Office");
    });

    test("an unchanged-value save does not touch updated_at or the profile", async () => {
      const id = await submitted();
      const before = await pool.query("select updated_at::text as v from public.applicant_profiles where applicant_id = $1", [id]);
      const result = await saveSection(client, office, id, "address", {}, pool);
      expect(result.outcome).toBe("no_change");
      const after = await pool.query("select updated_at::text as v from public.applicant_profiles where applicant_id = $1", [id]);
      expect(after.rows[0].v).toBe(before.rows[0].v);
    });

    test("a staff save leaves the applicant's activity, step and declarations untouched", async () => {
      const id = await submitted();
      const snapshot = async () =>
        (
          await pool.query(
            `select a.status, a.current_step, a.last_activity_at::text as last_activity_at, a.email,
                    p.information_correct, p.privacy_notice_acknowledged, p.privacy_notice_version,
                    p.declarations_confirmed_at::text as declarations_confirmed_at, p.nationality, p.is_eu_citizen, p.branch,
                    w.status as workflow
             from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id
             join public.applicant_office_workflow w on w.applicant_id = a.id where a.id = $1`,
            [id],
          )
        ).rows[0];
      const before = await snapshot();
      await saveSection(client, office, id, "personal", { last_name: "Anders" }, pool);
      expect(await snapshot()).toEqual(before);
    });

    test("the event field registry stores only keys the UI knows (no unknown field keys)", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "personal", { last_name: "Reg", gender: "Divers" }, pool);
      const { STAFF_FIELD_KEYS } = await import("@/lib/staff-edit/field-registry");
      const keys = await pool.query(
        "select distinct f.field_key from public.applicant_change_event_fields f join public.applicant_change_events e on e.id = f.event_id where e.applicant_id = $1",
        [id],
      );
      for (const row of keys.rows) expect(STAFF_FIELD_KEYS).toContain(row.field_key);
    });
  });

  // -------------------------------------------------------------------
  // Sensitive values in the history
  // -------------------------------------------------------------------
  describe("sensitive values", () => {
    test("IBAN and Steuer-ID are stored masked (last 4); the SSN is only recorded as changed", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "bank", { iban: IBAN_B }, pool);
      await saveSection(client, office, id, "tax", { tax_id: TAX_ID_A }, pool);
      await saveSection(client, office, id, "tax", { tax_id: TAX_ID_B }, pool);
      await saveSection(client, office, id, "insurance", { social_security_number: SSN_A }, pool);

      const events = await listChanges(client, office.userId, "office", id);
      const byKey = (key: string) => events.flatMap((e) => e.fields).filter((f) => f.field_key === key);
      expect(byKey("iban")).toEqual([
        { field_key: "iban", previous_value: "•••• 3000", new_value: "•••• 2051", redaction: "masked_last4" },
      ]);
      expect(byKey("tax_id")).toEqual([
        { field_key: "tax_id", previous_value: "•••• 2719", new_value: "•••• 2816", redaction: "masked_last4" },
        { field_key: "tax_id", previous_value: null, new_value: "•••• 2719", redaction: "masked_last4" },
      ]);
      expect(byKey("social_security_number")).toEqual([
        { field_key: "social_security_number", previous_value: null, new_value: null, redaction: "changed_only" },
      ]);

      // nothing resembling a full identifier exists anywhere in the history tables
      const dump = await pool.query(
        `select (select coalesce(string_agg(e::text, ' '), '') from public.applicant_change_events e where e.applicant_id = $1)
              || ' ' ||
                (select coalesce(string_agg(f::text, ' '), '') from public.applicant_change_event_fields f
                 join public.applicant_change_events ev on ev.id = f.event_id where ev.applicant_id = $1) as text`,
        [id],
      );
      for (const secret of [IBAN_A, IBAN_B, TAX_ID_A, TAX_ID_B, SSN_A]) {
        expect(dump.rows[0].text).not.toContain(secret);
      }
    });

    test("the table itself refuses an unmasked sensitive value", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "personal", { last_name: "Host" }, pool);
      const event = await pool.query("select id from public.applicant_change_events where applicant_id = $1", [id]);
      for (const key of ["iban", "tax_id", "social_security_number"]) {
        await expect(
          pool.query(
            `insert into public.applicant_change_event_fields (event_id, ordinal, field_key, previous_value, new_value, redaction)
             values ($1, 9, $2, '"a"', '"b"', 'none')`,
            [event.rows[0].id, key],
          ),
        ).rejects.toThrow();
      }
      await expect(
        pool.query(
          `insert into public.applicant_change_event_fields (event_id, ordinal, field_key, previous_value, new_value, redaction)
           values ($1, 9, 'iban', '"DE89370400440532013000"', '"x"', 'masked_last4')`,
          [event.rows[0].id],
        ),
      ).rejects.toThrow();
    });

    test("a validation error never carries the submitted value", async () => {
      const id = await submitted();
      const state = await getEditState(client, office.userId, "office", id);
      const result = await callStaffUpdate(client, {
        actorUserId: office.userId, role: "office", applicantId: id, section: "bank",
        values: { account_holder: "Max", iban: "DE89370400440532013001" }, version: state.version,
      });
      const error = expectRpcError(result, "P0004");
      expect(JSON.stringify(error)).not.toContain("DE89370400440532013001");
    });
  });

  // -------------------------------------------------------------------
  // Lohn Erledigt interaction
  // -------------------------------------------------------------------
  describe("Lohn Erledigt", () => {
    async function complete(id: string) {
      return expectRpcSuccess(
        await client.rpc("lohn_complete_applicant_review", { p_lohn_user_id: lohn.userId, p_applicant_id: id }),
      );
    }

    test("Lohn may edit after Erledigt; the review is not reopened, and the indication is derived from timestamps", async () => {
      const id = await submitted();
      await exportApplicant(client, id, office.userId);
      // nothing outstanding, so the completed applicant is in Erledigt (an outstanding requirement would list it under
      // Nachreichung offen instead)
      await pool.query(
        `insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id)
         select r.id, r.applicant_id from public.applicant_document_requirements r where r.applicant_id = $1 on conflict do nothing`,
        [id],
      );

      // an edit BEFORE the completion does not show the indication
      await saveSection(client, lohn, id, "personal", { last_name: "VorErledigt" }, pool);
      await complete(id);
      let state = await getEditState(client, lohn.userId, "lohn", id);
      expect(state.last_completed_at).not.toBeNull();
      expect(state.lohn_changed_after_completion).toBe(false);

      // an edit AFTER the completion does
      const result = await saveSection(client, lohn, id, "personal", { last_name: "NachErledigt" }, pool);
      expect(result.outcome).toBe("saved");
      state = await getEditState(client, lohn.userId, "lohn", id);
      expect(state.can_edit).toBe(true);
      expect(state.lohn_changed_after_completion).toBe(true);

      // the completion state machine is untouched: still one completion, still 'completed'
      const completions = await pool.query("select count(*)::int as n from public.lohn_review_completions where applicant_id = $1", [id]);
      expect(completions.rows[0].n).toBe(1);
      const list = expectRpcSuccess(
        await client.rpc("lohn_list_reviews", { p_lohn_user_id: lohn.userId, p_state: "completed" }),
      ) as Array<{ items: Array<{ applicant_id: string }> }>;
      expect(list[0].items.some((r) => r.applicant_id === id)).toBe(true);
    });

    test("an Office edit before the handover never produces the indication", async () => {
      const id = await submitted();
      await saveSection(client, office, id, "personal", { last_name: "OfficeVor" }, pool);
      await exportApplicant(client, id, office.userId);
      await complete(id);
      const state = await getEditState(client, lohn.userId, "lohn", id);
      expect(state.lohn_changed_after_completion).toBe(false);
    });

    test("a repeat Erledigt with nothing new is the existing idempotent no-op, so the indication persists", async () => {
      const id = await submitted();
      await exportApplicant(client, id, office.userId);
      await complete(id);
      await saveSection(client, lohn, id, "address", { city: "Korrigiert" }, pool);
      expect((await getEditState(client, lohn.userId, "lohn", id)).lohn_changed_after_completion).toBe(true);
      await complete(id);
      expect((await getEditState(client, lohn.userId, "lohn", id)).lohn_changed_after_completion).toBe(true);
    });
  });
});
