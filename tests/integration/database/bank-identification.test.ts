import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { deleteTestOfficeUser, ensureTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { deleteTestLohnUser, ensureTestLohnUser, generateSyntheticLohnEmail } from "../../helpers/lohn-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  callStaffUpdate,
  countEvents,
  createSubmittedApplicant,
  exportApplicant,
  getEditState,
  listChanges,
  staffUpdateParams,
} from "../../helpers/staff-edit-fixtures";

// BANK-02: persisted bank identification (20261025100000_bank_identification.sql).
// The identification is derived by the application on the server; the database
// keeps it consistent with the IBAN stored in the same row and exposes it to
// Office and Lohn through the same access checks as their other read RPCs.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const COMMERZBANK_IBAN = "DE89370400440532013000"; // BLZ 37040044
const COMMERZBANK_OTHER_ACCOUNT = "DE62370400440532013001"; // same BLZ
const DKB_IBAN = "DE02120300000000202051"; // BLZ 12030000
const ING_IBAN = "DE12500105170648489890"; // BLZ 50010517
const UNKNOWN_BLZ_IBAN = "DE37999999990123456789"; // BLZ 99999999
const FOREIGN_IBAN = "GB29NWBK60161331926819";

const VERSION = "2026-09-07";

type Identification = {
  bank_code: string | null;
  bank_name: string | null;
  bic: string | null;
  status: string | null;
  version: string | null;
};

const COMMERZBANK: Identification = { bank_code: "37040044", bank_name: "Commerzbank", bic: "COBADEFFXXX", status: "identified", version: VERSION };
const DKB: Identification = { bank_code: "12030000", bank_name: "Deutsche Kreditbank Berlin", bic: "BYLADEM1001", status: "identified", version: VERSION };
const ING: Identification = { bank_code: "50010517", bank_name: "ING-DiBa", bic: "INGDDEFFXXX", status: "identified", version: VERSION };
const UNKNOWN: Identification = { bank_code: "99999999", bank_name: null, bic: null, status: "not_found", version: VERSION };
const FOREIGN: Identification = { bank_code: null, bank_name: null, bic: null, status: "not_applicable", version: VERSION };
const NONE: Identification = { bank_code: null, bank_name: null, bic: null, status: null, version: null };

function identificationParams(id: Identification | null) {
  return {
    p_bank_code: id?.bank_code ?? null,
    p_bank_name: id?.bank_name ?? null,
    p_bic: id?.bic ?? null,
    p_bank_lookup_status: id?.status ?? null,
    p_bank_directory_version: id?.version ?? null,
  };
}

describe.skipIf(!hasIsolatedTestEnvironment)("BANK-02 bank identification", { timeout: 180_000 }, () => {
  let client: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const officeEmail = generateSyntheticOfficeEmail();
  const lohnEmail = generateSyntheticLohnEmail();
  const otherBranchLohnEmail = generateSyntheticLohnEmail();
  let office: { userId: string; role: "office" };
  let lohn: { userId: string; role: "lohn" };
  let otherBranchLohn: { userId: string; role: "lohn" };

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    office = {
      userId: (await ensureTestOfficeUser(client, { email: officeEmail, password: "Test-Password-1!", fullName: "Olga Office" })).userId,
      role: "office",
    };
    lohn = {
      userId: (await ensureTestLohnUser(client, { email: lohnEmail, password: "Lohn-Test-Password-1!", fullName: "Lena Lohn" })).userId,
      role: "lohn",
    };
    otherBranchLohn = {
      userId: (
        await ensureTestLohnUser(client, { email: otherBranchLohnEmail, password: "Lohn-Test-Password-1!", fullName: "Hans Lohn", branch: "Hannover" })
      ).userId,
      role: "lohn",
    };
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
    await deleteTestLohnUser(client, lohnEmail);
    await deleteTestLohnUser(client, otherBranchLohnEmail);
    await pool.end();
  });

  const submitted = () => createSubmittedApplicant(client, tracker);

  async function freshDraft(): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    return applicantId;
  }

  /** The applicant step's save, with the identification the server derived. */
  function saveBank(applicantId: string, iban: string, id: Identification | null, holder = "Erika Mustermann") {
    return client.rpc("update_bank_details", {
      p_applicant_id: applicantId,
      p_account_holder: holder,
      p_iban: iban,
      p_tax_id: null,
      p_tax_id_provided_to_other_employer: false,
      p_social_security_number: null,
      ...identificationParams(id),
    });
  }

  async function stored(applicantId: string): Promise<Identification & { iban: string | null; source: string | null; identified_at: string | null }> {
    const { rows } = await pool.query(
      `select iban, bank_code, bank_name, bic, bank_lookup_status as status, bank_directory_version as version,
              bank_lookup_source as source, bank_identified_at as identified_at
         from public.applicant_profiles where applicant_id = $1`,
      [applicantId],
    );
    return rows[0];
  }

  // -----------------------------------------------------------------------
  // Schema and existing rows
  // -----------------------------------------------------------------------
  describe("schema and legacy rows", () => {
    test("a row that was never identified has every identification column NULL", async () => {
      const id = await freshDraft();
      expect(await stored(id)).toMatchObject({ ...NONE, source: null, identified_at: null });
    });

    test("saving the bank step without any identification (an application build from before BANK-02) still works and stores none", async () => {
      const id = await freshDraft();
      // exactly the old 5-argument call
      expectRpcSuccess(
        await client.rpc("update_bank_details", {
          p_applicant_id: id,
          p_account_holder: "Erika Mustermann",
          p_iban: COMMERZBANK_IBAN,
          p_tax_id: null,
          p_tax_id_provided_to_other_employer: false,
          p_social_security_number: null,
        }),
      );
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...NONE });
    });

    test("the previous 5-argument signature is replaced by the current one (named arguments with defaults keep old callers working)", async () => {
      // BANK-02 made it a 10-argument function; the Steuer-ID follow-up question (20261105090000) appended the optional
      // p_tax_id_provided_to_other_employer boolean, so the current signature has 11 arguments. Neither older signature may remain.
      const { rows } = await pool.query(
        `select to_regprocedure('public.update_bank_details(uuid, text, text, text, text)') as old_signature,
                to_regprocedure('public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text)') as bank_02_signature,
                to_regprocedure('public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text, boolean)') as new_signature`,
      );
      expect(rows[0].old_signature).toBeNull();
      expect(rows[0].bank_02_signature).toBeNull();
      expect(rows[0].new_signature).not.toBeNull();
    });

    test.each([
      ["a Bankleitzahl that is not eight digits", "bank_code = '1234'"],
      ["a malformed BIC", "bic = 'not-a-bic'"],
      ["a bank name without a status", "bank_name = 'Commerzbank'"],
      ["a directory version that is not a date", "bank_directory_version = 'latest'"],
      ["a source that is not the Bundesbank directory", "bank_lookup_source = 'somewhere'"],
      ["an empty bank name", "bank_name = ''"],
    ])("rejects a row with %s (CHECK constraint)", async (_label, assignment) => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, null));
      await expect(
        pool.query(`update public.applicant_profiles set ${assignment} where applicant_id = $1`, [id]),
      ).rejects.toMatchObject({ code: "23514" });
    });

    test("an unknown lookup status or a status without its data is never stored: the binding trigger clears it", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));
      await pool.query("update public.applicant_profiles set bank_lookup_status = 'guessed' where applicant_id = $1", [id]);
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...NONE });
    });

    test("an 'identified' row must be complete: a name and a BIC-less bank are both fine, a missing name is not", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, { ...COMMERZBANK, bic: null }));
      expect(await stored(id)).toMatchObject({ status: "identified", bic: null, bank_name: "Commerzbank" });

      await expect(
        pool.query("update public.applicant_profiles set bank_name = null where applicant_id = $1", [id]),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  // -----------------------------------------------------------------------
  // Applicant save
  // -----------------------------------------------------------------------
  describe("update_bank_details stores the identification with the IBAN", () => {
    test("identified: every column, the source and a timestamp", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));

      const row = await stored(id);
      expect(row).toMatchObject({ iban: COMMERZBANK_IBAN, ...COMMERZBANK, source: "bundesbank_blz" });
      expect(row.identified_at).not.toBeNull();
    });

    test("not_found keeps the Bankleitzahl and no name or BIC", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, UNKNOWN_BLZ_IBAN, UNKNOWN));
      expect(await stored(id)).toMatchObject({ iban: UNKNOWN_BLZ_IBAN, ...UNKNOWN });
    });

    test("a foreign IBAN is stored as not_applicable with no bank data", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, FOREIGN_IBAN, FOREIGN));
      expect(await stored(id)).toMatchObject({ iban: FOREIGN_IBAN, ...FOREIGN });
    });

    test("a bank without a published BIC is stored with bic NULL", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, { ...COMMERZBANK, bic: null }));
      expect((await stored(id)).bic).toBeNull();
    });

    test("changing the IBAN to another bank replaces the identification in the same save", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));
      expectRpcSuccess(await saveBank(id, DKB_IBAN, DKB));
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...DKB });
    });

    test("saving a new IBAN WITHOUT an identification clears the old one - an old bank never stays next to a new IBAN", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));
      expectRpcSuccess(await saveBank(id, DKB_IBAN, null));
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test("the database never keeps an identification that does not describe the IBAN it is saved with", async () => {
      const id = await freshDraft();

      // another bank's identification
      expectRpcSuccess(await saveBank(id, DKB_IBAN, COMMERZBANK));
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });

      // a bank identification for a foreign IBAN, and 'not_applicable' for a German one
      expectRpcSuccess(await saveBank(id, FOREIGN_IBAN, COMMERZBANK));
      expect(await stored(id)).toMatchObject({ iban: FOREIGN_IBAN, ...NONE });
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, FOREIGN));
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...NONE });

      // not_found for a Bankleitzahl that is not the IBAN's
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, UNKNOWN));
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...NONE });
    });

    test("an IBAN typed with spaces and lowercase letters is bound exactly like its normalized form", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, "de89 3704 0044 0532 0130 00", COMMERZBANK));
      expect(await stored(id)).toMatchObject({ iban: "de89 3704 0044 0532 0130 00", ...COMMERZBANK });
    });

    test("an invalid IBAN is refused (P0004) and rolls the identification back with everything else", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));

      expectRpcError(await saveBank(id, "DE89370400440532013001", DKB), "P0004");

      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...COMMERZBANK });
    });

    test("a blank account holder is still refused (P0004) and nothing is stored", async () => {
      const id = await freshDraft();
      expectRpcError(await saveBank(id, DKB_IBAN, DKB, "   "), "P0004");
      expect(await stored(id)).toMatchObject({ iban: null, ...NONE });
    });

    test("an unknown applicant is still P0002", async () => {
      expectRpcError(await saveBank("00000000-0000-0000-0000-000000000000", DKB_IBAN, DKB), "P0002");
    });

    test("two concurrent saves of different banks leave the identification bound to the IBAN that won", async () => {
      const id = await freshDraft();
      await Promise.all([
        saveBank(id, COMMERZBANK_IBAN, COMMERZBANK),
        saveBank(id, DKB_IBAN, DKB),
        saveBank(id, ING_IBAN, ING),
      ]);

      const row = await stored(id);
      const byIban: Record<string, Identification> = { [COMMERZBANK_IBAN]: COMMERZBANK, [DKB_IBAN]: DKB, [ING_IBAN]: ING };
      expect(row).toMatchObject(byIban[row.iban as string]);
    });
  });

  // -----------------------------------------------------------------------
  // Binding to the IBAN, whoever writes it
  // -----------------------------------------------------------------------
  describe("the identification can never outlive the IBAN it describes (trigger)", () => {
    async function identifiedDraft(): Promise<string> {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));
      return id;
    }

    test("a different Bankleitzahl clears it, whichever statement changes the IBAN", async () => {
      const id = await identifiedDraft();
      await pool.query("update public.applicant_profiles set iban = $1 where applicant_id = $2", [DKB_IBAN, id]);
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test("a different account at the SAME bank keeps it - that is exactly what it was derived from", async () => {
      const id = await identifiedDraft();
      await pool.query("update public.applicant_profiles set iban = $1 where applicant_id = $2", [COMMERZBANK_OTHER_ACCOUNT, id]);
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_OTHER_ACCOUNT, ...COMMERZBANK });
    });

    test("removing the IBAN or switching to a foreign one clears it", async () => {
      const first = await identifiedDraft();
      await pool.query("update public.applicant_profiles set iban = null where applicant_id = $1", [first]);
      expect(await stored(first)).toMatchObject({ iban: null, ...NONE });

      const second = await identifiedDraft();
      await pool.query("update public.applicant_profiles set iban = $1 where applicant_id = $2", [FOREIGN_IBAN, second]);
      expect(await stored(second)).toMatchObject({ iban: FOREIGN_IBAN, ...NONE });
    });

    test("a foreign identification survives a change to another foreign IBAN but not to a German one", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, FOREIGN_IBAN, FOREIGN));
      await pool.query("update public.applicant_profiles set iban = $1 where applicant_id = $2", ["FR1420041010050500013M02606", id]);
      expect(await stored(id)).toMatchObject({ ...FOREIGN });
      await pool.query("update public.applicant_profiles set iban = $1 where applicant_id = $2", [DKB_IBAN, id]);
      expect(await stored(id)).toMatchObject({ ...NONE });
    });

    test("writing identification columns directly cannot attach another bank to the stored IBAN", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, DKB_IBAN, null));
      await pool.query(
        `update public.applicant_profiles set bank_code = '37040044', bank_name = 'Commerzbank', bic = 'COBADEFFXXX',
           bank_lookup_status = 'identified', bank_lookup_source = 'bundesbank_blz', bank_directory_version = '2026-09-07',
           bank_identified_at = now() where applicant_id = $1`,
        [id],
      );
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test("changing other columns leaves a valid identification alone", async () => {
      const id = await identifiedDraft();
      await pool.query("update public.applicant_profiles set tax_id = '86095742719' where applicant_id = $1", [id]);
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...COMMERZBANK });
    });

    test("a not_found identification for a DE IBAN of another length has no Bankleitzahl and stays bound to such IBANs only", async () => {
      const id = await freshDraft();
      // generic ISO 13616 validity: a 25-character DE IBAN is accepted by the existing validation
      const odd = "DE51370400440532013000123";
      expectRpcSuccess(await saveBank(id, odd, { bank_code: null, bank_name: null, bic: null, status: "not_found", version: VERSION }));
      expect(await stored(id)).toMatchObject({ iban: odd, bank_code: null, status: "not_found" });
      await pool.query("update public.applicant_profiles set iban = $1 where applicant_id = $2", [COMMERZBANK_IBAN, id]);
      expect(await stored(id)).toMatchObject({ ...NONE });
    });
  });

  // -----------------------------------------------------------------------
  // set_bank_identification
  // -----------------------------------------------------------------------
  describe("set_bank_identification", () => {
    test("stores the identification for the IBAN already stored and returns the stored status", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, DKB_IBAN, null));

      const status = expectRpcSuccess(await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(DKB) }));

      expect(status).toBe("identified");
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...DKB, source: "bundesbank_blz" });
    });

    test("persists nothing and returns NULL when the identification no longer describes the stored IBAN", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, DKB_IBAN, null));

      const result = await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(COMMERZBANK) });

      expect(result.error).toBeNull();
      expect(result.data).toBeNull();
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test("works for not_found and not_applicable", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, UNKNOWN_BLZ_IBAN, null));
      expect(expectRpcSuccess(await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(UNKNOWN) }))).toBe("not_found");

      expectRpcSuccess(await saveBank(id, FOREIGN_IBAN, null));
      expect(expectRpcSuccess(await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(FOREIGN) }))).toBe("not_applicable");
    });

    test("validates its input: a missing or unknown status is P0004, an unknown applicant P0002", async () => {
      const id = await freshDraft();
      expectRpcError(await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(null) }), "P0004");
      expectRpcError(
        await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams({ ...DKB, status: "guessed" }) }),
        "P0004",
      );
      expectRpcError(
        await client.rpc("set_bank_identification", { p_applicant_id: "00000000-0000-0000-0000-000000000000", ...identificationParams(DKB) }),
        "P0002",
      );
    });

    test("is not callable by anon or authenticated", async () => {
      const id = await freshDraft();
      expectPermissionDenied(await createTestAnonClient().rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(DKB) }));
    });
  });

  // -----------------------------------------------------------------------
  // Office read
  // -----------------------------------------------------------------------
  describe("office_get_applicant_bank", () => {
    test("returns the stored identification to an Office user of the applicant's branch", async () => {
      const id = await submitted();
      await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(COMMERZBANK) });

      const rows = expectRpcSuccess(await client.rpc("office_get_applicant_bank", { p_applicant_id: id, p_office_branch: "Mannheim" })) as Array<Record<string, unknown>>;

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ bank_code: "37040044", bank_name: "Commerzbank", bic: "COBADEFFXXX", bank_lookup_status: "identified", bank_directory_version: VERSION });
      expect(Object.keys(rows[0]).sort()).toEqual(
        ["bank_code", "bank_directory_version", "bank_identified_at", "bank_lookup_status", "bank_name", "bic"],
      );
    });

    test("is refused for another branch (P0002, no existence oracle), for a missing branch (P0004) and for anon", async () => {
      const id = await submitted();
      expectRpcError(await client.rpc("office_get_applicant_bank", { p_applicant_id: id, p_office_branch: "Hannover" }), "P0002");
      expectRpcError(await client.rpc("office_get_applicant_bank", { p_applicant_id: "00000000-0000-0000-0000-000000000000", p_office_branch: "Mannheim" }), "P0002");
      expectRpcError(await client.rpc("office_get_applicant_bank", { p_applicant_id: id }), "P0004");
      expectPermissionDenied(await createTestAnonClient().rpc("office_get_applicant_bank", { p_applicant_id: id, p_office_branch: "Mannheim" }));
    });
  });

  // -----------------------------------------------------------------------
  // Lohn read
  // -----------------------------------------------------------------------
  describe("lohn_get_applicant_bank", () => {
    test("returns holder, IBAN and the stored identification for an exported applicant of the Lohn user's branch", async () => {
      const id = await submitted();
      await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(COMMERZBANK) });
      await exportApplicant(client, id, office.userId);

      const rows = expectRpcSuccess(await client.rpc("lohn_get_applicant_bank", { p_lohn_user_id: lohn.userId, p_applicant_id: id })) as Array<Record<string, unknown>>;

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        account_holder: expect.any(String),
        iban: COMMERZBANK_IBAN,
        bank_code: "37040044",
        bank_name: "Commerzbank",
        bic: "COBADEFFXXX",
        bank_lookup_status: "identified",
      });
    });

    test("is refused (P0002) before the export, for another branch's Lohn user and for an unknown applicant", async () => {
      const notExported = await submitted();
      expectRpcError(await client.rpc("lohn_get_applicant_bank", { p_lohn_user_id: lohn.userId, p_applicant_id: notExported }), "P0002");

      const exported = await submitted();
      await exportApplicant(client, exported, office.userId);
      expectRpcError(await client.rpc("lohn_get_applicant_bank", { p_lohn_user_id: otherBranchLohn.userId, p_applicant_id: exported }), "P0002");
      expectRpcError(await client.rpc("lohn_get_applicant_bank", { p_lohn_user_id: lohn.userId, p_applicant_id: "00000000-0000-0000-0000-000000000000" }), "P0002");
    });

    test("fails closed for an Office user id and for anon", async () => {
      const id = await submitted();
      await exportApplicant(client, id, office.userId);
      expectRpcError(await client.rpc("lohn_get_applicant_bank", { p_lohn_user_id: office.userId, p_applicant_id: id }), "42501");
      expectPermissionDenied(await createTestAnonClient().rpc("lohn_get_applicant_bank", { p_lohn_user_id: lohn.userId, p_applicant_id: id }));
    });
  });

  // -----------------------------------------------------------------------
  // Staff corrections: ONE authorized, audited transaction
  // -----------------------------------------------------------------------
  describe("staff corrections: IBAN and bank identification in one authorized transaction", () => {
    type Actor = { userId: string; role: "office" | "lohn" };

    /** The application's call: the correction with the identification derived on the server. */
    async function correct(
      actor: Actor,
      applicantId: string,
      values: Record<string, unknown>,
      id: Identification | null,
      version?: string,
    ) {
      const expectedVersion = version ?? (await getEditState(client, actor.userId, actor.role, applicantId)).version;
      return client.rpc("staff_update_applicant_profile", {
        ...staffUpdateParams({ actorUserId: actor.userId, role: actor.role, applicantId, section: "bank", values, version: expectedVersion }),
        ...identificationParams(id),
      });
    }

    const bankValues = (iban: string, holder = "Max Mustermann") => ({ account_holder: holder, iban });

    async function identifiedSubmitted(id: Identification = COMMERZBANK): Promise<string> {
      const applicantId = await submitted();
      await client.rpc("set_bank_identification", { p_applicant_id: applicantId, ...identificationParams(id) });
      return applicantId;
    }

    async function snapshot(applicantId: string) {
      return { row: await stored(applicantId), events: await countEvents(pool, applicantId) };
    }

    test("Office before the export: the corrected IBAN and its identification are saved together; the old bank is never visible", async () => {
      const id = await identifiedSubmitted();
      const events = await countEvents(pool, id);

      const rows = expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN), DKB)) as Array<{ outcome: string; changed_fields: string[] }>;

      expect(rows[0]).toMatchObject({ outcome: "saved", changed_fields: ["iban"] });
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...DKB, source: "bundesbank_blz" });
      expect(await countEvents(pool, id)).toBe(events + 1);
    });

    test("Lohn after the export: the same single call", async () => {
      const id = await identifiedSubmitted();
      await exportApplicant(client, id, office.userId);

      const rows = expectRpcSuccess(await correct(lohn, id, bankValues(ING_IBAN), ING)) as Array<{ outcome: string }>;

      expect(rows[0].outcome).toBe("saved");
      expect(await stored(id)).toMatchObject({ iban: ING_IBAN, ...ING });
    });

    test("an unknown bank and a foreign IBAN are corrected and stored with their neutral identification", async () => {
      const id = await identifiedSubmitted();
      expectRpcSuccess(await correct(office, id, bankValues(UNKNOWN_BLZ_IBAN), UNKNOWN));
      expect(await stored(id)).toMatchObject({ iban: UNKNOWN_BLZ_IBAN, ...UNKNOWN });

      expectRpcSuccess(await correct(office, id, bankValues(FOREIGN_IBAN), FOREIGN));
      expect(await stored(id)).toMatchObject({ iban: FOREIGN_IBAN, ...FOREIGN });
    });

    test("an old application build (the six-argument call) corrects the IBAN and stores no identification - never the old bank", async () => {
      const id = await identifiedSubmitted();
      const state = await getEditState(client, office.userId, "office", id);

      const rows = expectRpcSuccess(
        await callStaffUpdate(client, { actorUserId: office.userId, role: "office", applicantId: id, section: "bank", values: bankValues(DKB_IBAN), version: state.version }),
      ) as Array<{ outcome: string }>;

      expect(rows[0].outcome).toBe("saved");
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test.each([
      ["Office after the export", async (id: string) => correct(office, id, bankValues(DKB_IBAN), DKB, "2026-01-01T00:00:00+00:00"), "exported"],
      ["Lohn before the export", async (id: string) => correct(lohn, id, bankValues(DKB_IBAN), DKB, "2026-01-01T00:00:00+00:00"), "not_exported"],
    ])("%s: refused, and neither the IBAN, the holder, the identification nor the history changes", async (_label, attempt, when) => {
      const id = await identifiedSubmitted();
      if (when === "exported") await exportApplicant(client, id, office.userId);
      const before = await snapshot(id);

      const result = await attempt(id);

      if (when === "exported") {
        const rows = expectRpcSuccess(result) as Array<{ outcome: string; block_reason: string }>;
        expect(rows[0]).toMatchObject({ outcome: "blocked", block_reason: "exported_locked" });
      } else {
        expectRpcError(result, "P0002");
      }
      expect(await snapshot(id)).toEqual(before);
    });

    test("another branch's staff, a wrong role for the id, and anon change nothing", async () => {
      const id = await identifiedSubmitted();
      await exportApplicant(client, id, office.userId);
      const before = await snapshot(id);
      const version = (await getEditState(client, lohn.userId, "lohn", id)).version;

      expectRpcError(await correct(otherBranchLohn, id, bankValues(DKB_IBAN), DKB, version), "P0002");
      expectRpcError(await correct({ userId: office.userId, role: "lohn" }, id, bankValues(DKB_IBAN), DKB, version), "42501");
      expectPermissionDenied(
        await createTestAnonClient().rpc("staff_update_applicant_profile", {
          ...staffUpdateParams({ actorUserId: lohn.userId, role: "lohn", applicantId: id, section: "bank", values: bankValues(DKB_IBAN), version }),
          ...identificationParams(DKB),
        }),
      );

      expect(await snapshot(id)).toEqual(before);
    });

    test("an invalid IBAN is refused (P0004) and nothing is half-saved: no new IBAN, no new identification, no history", async () => {
      const id = await identifiedSubmitted();
      const before = await snapshot(id);

      expectRpcError(await correct(office, id, bankValues("DE89370400440532013001"), DKB), "P0004");
      expectRpcError(await correct(office, id, bankValues(DKB_IBAN, "   "), DKB), "P0004");

      expect(await snapshot(id)).toEqual(before);
    });

    test("a stale form (version conflict) is rejected without touching the identification", async () => {
      const id = await identifiedSubmitted();
      const staleVersion = (await getEditState(client, office.userId, "office", id)).version;
      expectRpcSuccess(await correct(office, id, bankValues(ING_IBAN), ING)); // a newer correction wins
      const before = await snapshot(id);

      const rows = expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN), DKB, staleVersion)) as Array<{ outcome: string }>;

      expect(rows[0].outcome).toBe("conflict");
      expect(await snapshot(id)).toEqual(before);
      expect(await stored(id)).toMatchObject({ iban: ING_IBAN, ...ING });
    });

    test("an identification that belongs to a different IBAN (a stale result) is dropped; the correction itself is saved", async () => {
      const id = await identifiedSubmitted();

      const rows = expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN), COMMERZBANK)) as Array<{ outcome: string }>;

      expect(rows[0].outcome).toBe("saved");
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test.each([
      ["a bank name missing for 'identified'", { ...DKB, bank_name: null }],
      ["a malformed BIC", { ...DKB, bic: "not-a-bic" }],
      ["a malformed directory version", { ...DKB, version: "latest" }],
      ["an unknown status", { ...DKB, status: "guessed" }],
    ])("an identification that cannot be stored (%s) never blocks the correction: the IBAN is saved without identification", async (_label, bad) => {
      const id = await identifiedSubmitted();

      const rows = expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN), bad)) as Array<{ outcome: string }>;

      expect(rows[0].outcome).toBe("saved");
      expect(await stored(id)).toMatchObject({ iban: DKB_IBAN, ...NONE });
    });

    test("an identification is refused for any other section (P0004) and nothing changes", async () => {
      const id = await identifiedSubmitted();
      const before = await snapshot(id);
      const state = await getEditState(client, office.userId, "office", id);

      const result = await client.rpc("staff_update_applicant_profile", {
        ...staffUpdateParams({ actorUserId: office.userId, role: "office", applicantId: id, section: "tax", values: { tax_id: null }, version: state.version }),
        ...identificationParams(DKB),
      });

      expect(expectRpcError(result, "P0004").hint).toBe("identification_not_applicable");
      expect(await snapshot(id)).toEqual(before);
    });

    test("correcting only the account holder keeps the stored identification untouched (same timestamp)", async () => {
      const id = await identifiedSubmitted();
      const before = await stored(id);

      const rows = expectRpcSuccess(await correct(office, id, bankValues(COMMERZBANK_IBAN, "Erika Neumann"), DKB)) as Array<{ outcome: string; changed_fields: string[] }>;

      expect(rows[0]).toMatchObject({ outcome: "saved", changed_fields: ["account_holder"] });
      const after = await stored(id);
      expect(after).toMatchObject({ iban: COMMERZBANK_IBAN, ...COMMERZBANK });
      expect(after.identified_at).toEqual(before.identified_at);
    });

    test("saving the section without any change is 'no_change' and never rewrites the identification", async () => {
      const id = await identifiedSubmitted();
      const before = await snapshot(id);

      const rows = expectRpcSuccess(await correct(office, id, bankValues(COMMERZBANK_IBAN), DKB)) as Array<{ outcome: string }>;

      expect(rows[0].outcome).toBe("no_change");
      expect(await snapshot(id)).toEqual(before);
    });

    test("a correction within the same Bankleitzahl keeps a valid identification and records the new account", async () => {
      const id = await identifiedSubmitted();
      expectRpcSuccess(await correct(office, id, bankValues(COMMERZBANK_OTHER_ACCOUNT), COMMERZBANK));
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_OTHER_ACCOUNT, ...COMMERZBANK });
    });

    test("concurrent corrections: exactly one wins, the other is a conflict, and the identification belongs to the winner's IBAN", async () => {
      for (let round = 0; round < 3; round += 1) {
        const id = await identifiedSubmitted();
        const version = (await getEditState(client, office.userId, "office", id)).version;

        const [a, b] = await Promise.all([
          correct(office, id, bankValues(DKB_IBAN), DKB, version),
          correct(office, id, bankValues(ING_IBAN), ING, version),
        ]);

        const outcomes = [a, b].map((r) => (expectRpcSuccess(r) as Array<{ outcome: string }>)[0].outcome).sort();
        expect(outcomes).toEqual(["conflict", "saved"]);
        const row = await stored(id);
        expect(row).toMatchObject(row.iban === DKB_IBAN ? DKB : ING);
        expect(row.iban === DKB_IBAN || row.iban === ING_IBAN).toBe(true);
        expect(await countEvents(pool, id)).toBe(1);
      }
    });

    test("an identification arriving late for an IBAN that has since been corrected again is never stored (set_bank_identification)", async () => {
      const id = await identifiedSubmitted();
      expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN), DKB));
      expectRpcSuccess(await correct(office, id, bankValues(ING_IBAN), ING));

      const late = await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(DKB) });

      expect(late.data).toBeNull();
      expect(await stored(id)).toMatchObject({ iban: ING_IBAN, ...ING });
    });

    test("audit: one event per saved correction lists only the changed holder/IBAN fields (IBAN masked) and never the bank identification", async () => {
      const id = await identifiedSubmitted();

      expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN), DKB));
      expectRpcSuccess(await correct(office, id, bankValues(DKB_IBAN, "Erika Neumann"), DKB));

      const history = await listChanges(client, office.userId, "office", id);
      expect(history).toHaveLength(2);
      expect(history.map((event) => event.fields.map((field) => field.field_key)).sort()).toEqual([["account_holder"], ["iban"]]);
      const text = JSON.stringify(history);
      expect(text).not.toContain(COMMERZBANK_IBAN);
      expect(text).not.toContain(DKB_IBAN);
      expect(text).not.toMatch(/Commerzbank|Deutsche Kreditbank|COBADEFFXXX|BYLADEM1001|bank_name|bank_code|bic/i);
    });

    test("edit state is unchanged: Office may edit before the export and Lohn after it", async () => {
      const id = await submitted();
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(true);
      await exportApplicant(client, id, office.userId);
      expect((await getEditState(client, office.userId, "office", id)).can_edit).toBe(false);
      expect((await getEditState(client, lohn.userId, "lohn", id)).can_edit).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // Submission and privileges
  // -----------------------------------------------------------------------
  describe("submission and privileges", () => {
    test("an identification saved in the bank step survives the submission of the onboarding", async () => {
      const id = await freshDraft();
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));
      const { completeEuApplicantProfile } = await import("../../helpers/applicant-fixtures");
      await completeEuApplicantProfile(client, id, { employmentV2: true });
      // completing the profile saves the default bank details again WITHOUT an identification (old-style call)
      expect(await stored(id)).toMatchObject({ ...NONE });
      expectRpcSuccess(await saveBank(id, COMMERZBANK_IBAN, COMMERZBANK));
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: id,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "test-v1",
        }),
      );
      expect(await stored(id)).toMatchObject({ iban: COMMERZBANK_IBAN, ...COMMERZBANK });
    });

    test("after submission the applicant's own bank save is refused as before (P0003) and the identification is unchanged", async () => {
      const id = await submitted();
      await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(COMMERZBANK) });
      expectRpcError(await saveBank(id, DKB_IBAN, DKB), "P0003");
      expect(await stored(id)).toMatchObject({ ...COMMERZBANK });
    });

    test("EXECUTE: service_role only on every new or replaced function; the internal binding functions are not callable by clients", async () => {
      const { rows } = await pool.query(
        `select p.oid::regprocedure::text as sig,
                has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role,
                has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                p.prosecdef as security_definer,
                p.proconfig as config
           from pg_proc p
          where p.pronamespace = 'public'::regnamespace
            and p.proname in ('update_bank_details', 'set_bank_identification', 'office_get_applicant_bank', 'lohn_get_applicant_bank', 'internal_applicant_profiles_bank_binding', 'internal_bank_identification_describes_iban')
          order by p.proname`,
      );
      expect(rows).toHaveLength(6);
      for (const row of rows) {
        expect(row.anon, row.sig).toBe(false);
        expect(row.authenticated, row.sig).toBe(false);
        if (row.sig.includes("internal_applicant_profiles_bank_binding") || row.sig.includes("internal_bank_identification_describes_iban")) {
          expect(row.security_definer).toBe(false); // plain helper/trigger function, runs as the caller
        } else {
          expect(row.service_role, row.sig).toBe(true);
          expect(row.security_definer, row.sig).toBe(true);
          expect(row.config, row.sig).toEqual(['search_path=""']);
        }
      }
    });

    test("the replaced staff_update_applicant_profile keeps its privileges: service_role only, SECURITY DEFINER, empty search_path, one signature", async () => {
      const { rows } = await pool.query(
        `select p.oid::regprocedure::text as sig, p.prosecdef, p.proconfig,
                has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role,
                has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_execute
           from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'staff_update_applicant_profile'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ prosecdef: true, proconfig: ['search_path=""'], service_role: true, anon: false, authenticated: false, public_execute: false });
    });

    test("anon and authenticated cannot read the identification columns, directly or through PostgREST", async () => {
      const id = await submitted();
      await client.rpc("set_bank_identification", { p_applicant_id: id, ...identificationParams(COMMERZBANK) });

      const result = await createTestAnonClient().from("applicant_profiles").select("bank_name, bic, bank_code, bank_lookup_status").eq("applicant_id", id);
      const leaked = JSON.stringify(result.data ?? []);
      expect(leaked).not.toMatch(/Commerzbank|COBADEFFXXX/);
      if (result.error) expect(["42501"]).toContain(result.error.code);

      const { rows } = await pool.query(
        `select has_column_privilege('anon', 'public.applicant_profiles', c, 'SELECT') as anon,
                has_column_privilege('authenticated', 'public.applicant_profiles', c, 'SELECT') as authenticated
           from unnest(array['bank_code', 'bank_name', 'bic', 'bank_lookup_status', 'bank_lookup_source', 'bank_directory_version', 'bank_identified_at']) c`,
      );
      for (const row of rows) expect(row).toEqual({ anon: false, authenticated: false });
    });

    test("service_role may SELECT the identification columns and the binding trigger exists exactly once", async () => {
      const { rows: grants } = await pool.query(
        `select c, has_column_privilege('service_role', 'public.applicant_profiles', c, 'SELECT') as ok
           from unnest(array['bank_code', 'bank_name', 'bic', 'bank_lookup_status', 'bank_lookup_source', 'bank_directory_version', 'bank_identified_at']) c`,
      );
      expect(grants.every((row) => row.ok)).toBe(true);

      const { rows: triggers } = await pool.query(
        `select tgname from pg_trigger where tgrelid = 'public.applicant_profiles'::regclass and not tgisinternal and tgname like '%bank%'`,
      );
      expect(triggers).toEqual([{ tgname: "applicant_profiles_bank_identification_binding" }]);
    });
  });
});
