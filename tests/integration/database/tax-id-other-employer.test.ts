import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestAnonClient, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  completeEuApplicantProfile,
  createSyntheticApplicant,
  saveValidBankDetails,
} from "../../helpers/applicant-fixtures";
import {
  deleteTestOfficeUser,
  ensureTestOfficeUser,
  generateSyntheticOfficeEmail,
} from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  callStaffUpdate,
  createSubmittedApplicant,
  currentSectionValues,
  exportApplicant,
  getEditState,
  listChanges,
  saveSection,
} from "../../helpers/staff-edit-fixtures";

// Steuer-ID follow-up question (20261105090000_tax_id_provided_to_other_employer.sql):
// applicant_profiles.tax_id_provided_to_other_employer, nullable boolean. true = Ja, false = Nein,
// NULL = never answered (every historical row) - and NULL is never read as Nein.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const TAX_ID_A = "86095742719";
const TAX_ID_B = "47036892816";
const ANSWER = "tax_id_provided_to_other_employer";

describe.skipIf(!hasIsolatedTestEnvironment)("Steuer-ID follow-up question — database layer", { timeout: 120_000 }, () => {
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

  const answerOf = async (applicantId: string): Promise<boolean | null> =>
    (await pool.query(`select ${ANSWER} as a from public.applicant_profiles where applicant_id = $1`, [applicantId])).rows[0].a;
  const setAnswer = (applicantId: string, value: boolean | null) =>
    pool.query(`update public.applicant_profiles set ${ANSWER} = $2 where applicant_id = $1`, [applicantId, value]);
  const statusOf = async (applicantId: string) =>
    (await pool.query("select status from public.applicants where id = $1", [applicantId])).rows[0].status as string;
  const submissionCount = async (applicantId: string) =>
    Number((await pool.query("select count(*) from public.applicant_submissions where applicant_id = $1", [applicantId])).rows[0].count);

  async function freshApplicant(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  /** A complete, submittable in-progress applicant whose bank step stored `answer` (null = left unanswered). */
  async function submittable(answer: boolean | null): Promise<string> {
    const applicantId = await freshApplicant();
    await completeEuApplicantProfile(client, applicantId, { employmentV2: true });
    await setAnswer(applicantId, answer);
    return applicantId;
  }

  const submitLegacy = (applicantId: string) =>
    client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: "test-v1",
    });

  // -------------------------------------------------------------------
  // Column and update_bank_details
  // -------------------------------------------------------------------
  describe("storage", () => {
    test("the column is a nullable boolean with no default; a fresh applicant has NULL", async () => {
      const { rows } = await pool.query(
        `select data_type, is_nullable, column_default from information_schema.columns
          where table_schema = 'public' and table_name = 'applicant_profiles' and column_name = $1`,
        [ANSWER],
      );
      expect(rows).toEqual([{ data_type: "boolean", is_nullable: "YES", column_default: null }]);
      expect(await answerOf(await freshApplicant())).toBeNull();
    });

    test("update_bank_details stores Ja (true) and Nein (false)", async () => {
      const id = await freshApplicant();
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: true }));
      expect(await answerOf(id)).toBe(true);
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: false }));
      expect(await answerOf(id)).toBe(false);
    });

    test("saving the bank step without an answer never invents Nein: a fresh applicant stays NULL, a stored answer is kept", async () => {
      const id = await freshApplicant();
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: null }));
      expect(await answerOf(id)).toBeNull();

      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: true }));
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: null, accountHolder: "Erika Neu" }));
      expect(await answerOf(id)).toBe(true);
    });

    test("the answer is independent of the Steuer-ID: it can be Ja or Nein with an empty or a filled Steuer-ID", async () => {
      const id = await freshApplicant();
      for (const taxId of [null, TAX_ID_A]) {
        for (const answer of [true, false]) {
          expectRpcSuccess(await saveValidBankDetails(client, id, { taxId, taxIdProvidedToOtherEmployer: answer }));
          const row = (await pool.query(`select tax_id, ${ANSWER} as a from public.applicant_profiles where applicant_id = $1`, [id])).rows[0];
          expect(row).toEqual({ tax_id: taxId, a: answer });
        }
      }
    });

    test("exactly one update_bank_details exists (the previous 10-argument signature is gone) and it has the new parameter", async () => {
      const { rows } = await pool.query(
        `select pronargs, pg_get_function_identity_arguments(oid) as args from pg_proc
          where pronamespace = 'public'::regnamespace and proname = 'update_bank_details'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].pronargs).toBe(11);
      expect(rows[0].args).toContain("p_tax_id_provided_to_other_employer boolean");
    });

    test("a submitted applicant is locked: update_bank_details cannot change the answer (P0003)", async () => {
      const id = await createSubmittedApplicant(client, tracker, { link: false });
      expect(await answerOf(id)).toBe(false);
      expectRpcError(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: true }), "P0003");
      expect(await answerOf(id)).toBe(false);
    });
  });

  // -------------------------------------------------------------------
  // Permissions
  // -------------------------------------------------------------------
  describe("permissions", () => {
    test("anon cannot call update_bank_details or read the column; service_role reads it but cannot write it directly", async () => {
      const anon = createTestAnonClient();
      expectPermissionDenied(
        await anon.rpc("update_bank_details", {
          p_applicant_id: "00000000-0000-0000-0000-000000000000",
          p_account_holder: "x",
          p_iban: "DE89370400440532013000",
          p_tax_id: null,
          p_tax_id_provided_to_other_employer: true,
          p_social_security_number: null,
        }),
      );
      expectPermissionDenied(await anon.from("applicant_profiles").select(ANSWER).limit(1));

      const id = await freshApplicant();
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: true }));
      const read = await client.from("applicant_profiles").select(ANSWER).eq("applicant_id", id).single();
      expect(read.data).toEqual({ [ANSWER]: true });
      const direct = await client.from("applicant_profiles").update({ [ANSWER]: false }).eq("applicant_id", id);
      expectPermissionDenied(direct);
      expect(await answerOf(id)).toBe(true);
    });
  });

  // -------------------------------------------------------------------
  // Submit gate
  // -------------------------------------------------------------------
  describe("submit gate", () => {
    test("an unanswered question blocks a first submission (P0004, tax_id_other_employer_missing) and writes nothing", async () => {
      const id = await submittable(null);
      const error = expectRpcError(await submitLegacy(id), "P0004");
      expect(error.hint).toBe("tax_id_other_employer_missing");
      expect(await statusOf(id)).toBe("in_progress");
      expect(await submissionCount(id)).toBe(0);
      expect(await answerOf(id)).toBeNull();
    });

    test.each([
      ["Nein", false],
      ["Ja", true],
    ])("an explicit %s is a valid answer and the submission goes through", async (_label, answer) => {
      const id = await submittable(answer);
      expectRpcSuccess(await submitLegacy(id));
      expect(await statusOf(id)).toBe("submitted");
      expect(await submissionCount(id)).toBe(1);
      expect(await answerOf(id)).toBe(answer);
    });

    test("answering the question afterwards unblocks the same applicant", async () => {
      const id = await submittable(null);
      expect(expectRpcError(await submitLegacy(id), "P0004").hint).toBe("tax_id_other_employer_missing");
      expectRpcSuccess(await saveValidBankDetails(client, id, { taxIdProvidedToOtherEmployer: false }));
      expectRpcSuccess(await submitLegacy(id));
      expect(await statusOf(id)).toBe("submitted");
    });

    test("the gate does not hide or reorder the existing checks: an incomplete profile is still the generic P0004 first", async () => {
      const id = await freshApplicant();
      const error = expectRpcError(await submitLegacy(id), "P0004");
      expect(error.hint).not.toBe("tax_id_other_employer_missing");
    });

    test("a historical submitted applicant with NULL is never re-judged: the submission replays idempotently", async () => {
      const id = await submittable(false);
      expectRpcSuccess(await submitLegacy(id));
      await setAnswer(id, null); // what every applicant submitted before this feature looks like
      expectRpcSuccess(await submitLegacy(id));
      expect(await statusOf(id)).toBe("submitted");
      expect(await submissionCount(id)).toBe(1);
      expect(await answerOf(id)).toBeNull();
    });
  });

  // -------------------------------------------------------------------
  // Office and Lohn read models
  // -------------------------------------------------------------------
  describe("read models", () => {
    test.each([
      [true],
      [false],
      [null],
    ])("office_get_applicant_detail_v2 returns %s as stored (NULL stays NULL)", async (answer) => {
      const id = await createSubmittedApplicant(client, tracker, { link: false });
      await setAnswer(id, answer);
      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_detail_v2", { p_applicant_id: id, p_office_branch: "Mannheim" }),
      ) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0][ANSWER]).toBe(answer);
      // The neighbours are untouched.
      expect(rows[0]).toHaveProperty("tax_id");
      expect(rows[0]).toHaveProperty("social_security_number");
    });

    test.each([
      [true],
      [false],
      [null],
    ])("lohn_get_applicant_profile returns %s as stored (NULL stays NULL)", async (answer) => {
      const id = await createSubmittedApplicant(client, tracker);
      await exportApplicant(client, id, office.userId);
      await setAnswer(id, answer);
      const rows = expectRpcSuccess(
        await client.rpc("lohn_get_applicant_profile", { p_lohn_user_id: lohn.userId, p_applicant_id: id }),
      ) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0][ANSWER]).toBe(answer);
      expect(rows[0]).toHaveProperty("tax_id");
    });

    test("anon cannot execute the read models", async () => {
      const anon = createTestAnonClient();
      expectPermissionDenied(
        await anon.rpc("office_get_applicant_detail_v2", { p_applicant_id: "00000000-0000-0000-0000-000000000000", p_office_branch: "Mannheim" }),
      );
      expectPermissionDenied(
        await anon.rpc("lohn_get_applicant_profile", {
          p_lohn_user_id: "00000000-0000-0000-0000-000000000000",
          p_applicant_id: "00000000-0000-0000-0000-000000000000",
        }),
      );
    });
  });

  // -------------------------------------------------------------------
  // Staff corrections
  // -------------------------------------------------------------------
  describe("staff corrections (section 'tax')", () => {
    test("the section's keys are exactly tax_id and the answer", async () => {
      const { rows } = await pool.query("select public.internal_staff_section_keys('tax') as keys");
      expect(rows[0].keys).toEqual(["tax_id", ANSWER]);
    });

    async function expectInvalid(id: string, values: Record<string, unknown>, hint: string, actor = office) {
      const state = await getEditState(client, actor.userId, actor.role, id);
      const result = await callStaffUpdate(client, {
        actorUserId: actor.userId,
        role: actor.role,
        applicantId: id,
        section: "tax",
        values,
        version: state.version,
      });
      expect(expectRpcError(result, "P0004").hint).toBe(hint);
    }

    test("Office corrects Nein to Ja and back; the change is recorded unmasked with before and after", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      expect(await answerOf(id)).toBe(false);

      const yes = await saveSection(client, office, id, "tax", { [ANSWER]: true }, pool);
      expect(yes.outcome).toBe("saved");
      expect(yes.changed_fields).toEqual([ANSWER]);
      expect(await answerOf(id)).toBe(true);

      const no = await saveSection(client, office, id, "tax", { [ANSWER]: false }, pool);
      expect(no.outcome).toBe("saved");
      expect(await answerOf(id)).toBe(false);

      const events = await listChanges(client, office.userId, "office", id);
      const fields = events.flatMap((event) => event.fields).filter((field) => field.field_key === ANSWER);
      expect(fields).toEqual([
        { field_key: ANSWER, previous_value: true, new_value: false, redaction: "none" },
        { field_key: ANSWER, previous_value: false, new_value: true, redaction: "none" },
      ]);
    });

    test("an unchanged answer is a no-op", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      expect((await saveSection(client, office, id, "tax", { [ANSWER]: false }, pool)).outcome).toBe("no_change");
    });

    test("a historical NULL stays NULL when only the Steuer-ID is corrected (the question is not forced on a correction)", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await setAnswer(id, null);
      const result = await saveSection(client, office, id, "tax", { tax_id: TAX_ID_A }, pool);
      expect(result.outcome).toBe("saved");
      expect(result.changed_fields).toEqual(["tax_id"]);
      expect(await answerOf(id)).toBeNull();
      expect((await currentSectionValues(pool, id, "tax")).tax_id).toBe(TAX_ID_A);
    });

    test("an unchanged historical NULL is a no-op, and staff can set Ja or Nein on it", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await setAnswer(id, null);
      expect((await saveSection(client, office, id, "tax", {}, pool)).outcome).toBe("no_change");
      expect((await saveSection(client, office, id, "tax", { [ANSWER]: true }, pool)).outcome).toBe("saved");
      expect(await answerOf(id)).toBe(true);
    });

    test("an answered question cannot be blanked out again", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const current = await currentSectionValues(pool, id, "tax");
      await expectInvalid(id, { ...current, [ANSWER]: null }, `${ANSWER}:invalid`);
      expect(await answerOf(id)).toBe(false);
    });

    test("a non-boolean value is refused and nothing is written", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      const current = await currentSectionValues(pool, id, "tax");
      await expectInvalid(id, { ...current, [ANSWER]: "yes" }, `${ANSWER}:type`);
      expect(await answerOf(id)).toBe(false);
    });

    test("whole-section saves: tax_id is required, the answer key is optional (older applications), unknown keys are refused", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await expectInvalid(id, { [ANSWER]: true }, "missing_key");
      await expectInvalid(id, { tax_id: TAX_ID_A, [ANSWER]: true, extra: 1 }, "unknown_key");
    });

    test("an OLDER application that only sends tax_id keeps working and the stored answer is kept (rollout compatibility)", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await setAnswer(id, true);
      const state = await getEditState(client, office.userId, "office", id);
      const result = await callStaffUpdate(client, {
        actorUserId: office.userId,
        role: "office",
        applicantId: id,
        section: "tax",
        values: { tax_id: TAX_ID_B },
        version: state.version,
      });
      const [saved] = expectRpcSuccess(result) as Array<{ outcome: string; changed_fields: string[] }>;
      expect(saved.outcome).toBe("saved");
      expect(saved.changed_fields).toEqual(["tax_id"]);
      expect(await answerOf(id)).toBe(true);
      expect((await currentSectionValues(pool, id, "tax")).tax_id).toBe(TAX_ID_B);

      // and with a historical NULL the omitted key does not invent an answer
      await setAnswer(id, null);
      const again = await getEditState(client, office.userId, "office", id);
      const second = expectRpcSuccess(
        await callStaffUpdate(client, { actorUserId: office.userId, role: "office", applicantId: id, section: "tax", values: { tax_id: TAX_ID_A }, version: again.version }),
      ) as Array<{ outcome: string }>;
      expect(second[0].outcome).toBe("saved");
      expect(await answerOf(id)).toBeNull();
    });

    test("an invalid Steuer-ID is still refused with its own hint, whatever the answer", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await expectInvalid(id, { tax_id: "12345678901", [ANSWER]: true }, "tax_id:invalid");
      expect(await answerOf(id)).toBe(false);
    });

    test("both fields change in one event; the Steuer-ID is masked, the answer is not", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await saveSection(client, office, id, "tax", { tax_id: TAX_ID_B, [ANSWER]: true }, pool);
      const [event] = await listChanges(client, office.userId, "office", id);
      expect(event.fields).toEqual([
        { field_key: "tax_id", previous_value: null, new_value: "•••• 2816", redaction: "masked_last4" },
        { field_key: ANSWER, previous_value: false, new_value: true, redaction: "none" },
      ]);
    });

    test("Lohn may correct the answer after the export", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await exportApplicant(client, id, office.userId);
      const result = await saveSection(client, lohn, id, "tax", { [ANSWER]: true }, pool);
      expect(result.outcome).toBe("saved");
      expect(await answerOf(id)).toBe(true);
    });

    test("Office cannot correct it once the applicant is exported (unchanged handover rule)", async () => {
      const id = await createSubmittedApplicant(client, tracker);
      await exportApplicant(client, id, office.userId);
      const result = await saveSection(client, office, id, "tax", { [ANSWER]: true }, pool);
      expect(result.outcome).toBe("blocked");
      expect(await answerOf(id)).toBe(false);
    });
  });
});
