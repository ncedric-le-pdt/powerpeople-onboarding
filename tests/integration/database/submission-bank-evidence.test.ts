import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidAddress,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import {
  CURRENT_FORM_CATALOG,
  FORM_CATALOG_2026_10_26_V1,
  FORM_CATALOG_2026_10_26_V2,
  FORM_VERSION_2026_10_26_V1,
  FORM_VERSION_2026_10_26_V2,
  FORM_VERSION_2026_11_01_V3,
  FORM_VERSION_2026_11_05_V4,
  FORM_CATALOG_2026_11_05_V4,
  FORM_VERSION_2026_12_04_V5,
  FORM_CATALOG_2026_11_01_V3,
  ONBOARDING_FORM_VERSION,
  type CatalogField,
} from "@/lib/onboarding/form-catalog";
import { catalogCanonicalText, catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// EIN-01C: bank identification as submission evidence (catalog 2026-10-26-v2, migrations
// 20261027090000 / 20261027091000 / 20261027092000). All data is synthetic.

test.runIf(process.env.CI === "true" && !hasIsolatedTestEnvironment)(
  "EIN-01C database tests must not be skipped in CI: TEST_ENVIRONMENT is not 'true'",
  () => {
    throw new Error("CI did not provide the isolated test database (TEST_ENVIRONMENT !== 'true')");
  },
);

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const HASH_V1 = catalogSha256(FORM_CATALOG_2026_10_26_V1);
const HASH_V2 = catalogSha256(FORM_CATALOG_2026_10_26_V2);

const COMMERZBANK_IBAN = "DE89370400440532013000"; // BLZ 37040044
const DKB_IBAN = "DE02120300000000202051"; // BLZ 12030000
const UNKNOWN_BLZ_IBAN = "DE37999999990123456789"; // BLZ 99999999
const FOREIGN_IBAN = "GB29NWBK60161331926819";
const DIRECTORY_VERSION = "2026-09-07";

type Identification = {
  code: string | null;
  name: string | null;
  bic: string | null;
  status: "identified" | "not_found" | "not_applicable";
};

const COMMERZBANK: Identification = { code: "37040044", name: "Commerzbank", bic: "COBADEFFXXX", status: "identified" };
const DKB: Identification = { code: "12030000", name: "Deutsche Kreditbank Berlin", bic: "BYLADEM1001", status: "identified" };
const UNKNOWN_BANK: Identification = { code: "99999999", name: null, bic: null, status: "not_found" };
const FOREIGN: Identification = { code: null, name: null, bic: null, status: "not_applicable" };

describe.skipIf(!hasIsolatedTestEnvironment)("bank identification as submission evidence (EIN-01C)", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(() => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // ------------------------------------------------------------------------------------------
  // Fixtures
  // ------------------------------------------------------------------------------------------
  /** update_bank_details exactly as the applicant step calls it, with the identification the server derived. */
  function saveBank(applicantId: string, iban: string, identification: Identification | null) {
    return client.rpc("update_bank_details", {
      p_applicant_id: applicantId,
      p_account_holder: "Max Mustermann",
      p_iban: iban,
      p_tax_id: null,
      p_tax_id_provided_to_other_employer: false,
      p_social_security_number: null,
      p_bank_code: identification?.code ?? null,
      p_bank_name: identification?.name ?? null,
      p_bic: identification?.bic ?? null,
      p_bank_lookup_status: identification?.status ?? null,
      p_bank_directory_version: identification ? DIRECTORY_VERSION : null,
    });
  }

  /**
   * A submittable in-progress applicant. `identification === undefined` leaves the bank step as the
   * shared fixture saves it (IBAN, NO identification: what a draft saved before BANK-02 looks like).
   */
  async function applicant(iban: string = COMMERZBANK_IBAN, identification?: Identification | null) {
    const created = await createSyntheticApplicant(client);
    tracker.track(created.applicantId);
    const id = created.applicantId;
    expectRpcSuccess(await saveValidPersonalData(client, id, { nationality: "Deutschland" }));
    expectRpcSuccess(await saveValidAddress(client, id));
    expectRpcSuccess(await saveValidEmploymentV2(client, id, { desiredStartDate: "2027-01-01" }));
    if (identification === undefined) {
      expectRpcSuccess(await saveValidBankDetails(client, id, { iban }));
    } else {
      expectRpcSuccess(await saveBank(id, iban, identification));
    }
    expectRpcSuccess(await saveValidAdditionalInfo(client, id));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));
    return created;
  }

  const submitV2 = (applicantId: string, resumeTokenId: string, overrides: Record<string, unknown> = {}) =>
    client.rpc("submit_applicant_onboarding_v2", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
      p_form_version: FORM_VERSION_2026_10_26_V2,
      p_catalog_sha256: HASH_V2,
      p_session_resume_token_id: resumeTokenId,
      ...overrides,
    });

  const submitLegacy = (applicantId: string) =>
    client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
    });

  async function loadSubmission(applicantId: string) {
    const { rows } = await pool.query(
      "select form_version, evidence_level, snapshot_canonical, snapshot, snapshot_sha256 from public.applicant_submissions where applicant_id = $1",
      [applicantId],
    );
    return rows[0] as
      | { form_version: string; evidence_level: string; snapshot_canonical: string; snapshot: Json; snapshot_sha256: string }
      | undefined;
  }

  const countSubmissions = async (applicantId: string) =>
    Number((await pool.query("select count(*) from public.applicant_submissions where applicant_id = $1", [applicantId])).rows[0].count);

  const fieldsOf = (snapshot: Json): Json[] => snapshot.sections.flatMap((section: Json) => section.fields);
  const fieldOf = (snapshot: Json, id: string): Json => {
    const matches = fieldsOf(snapshot).filter((field) => field.id === id);
    expect(matches, `field ${id}`).toHaveLength(1);
    return matches[0];
  };
  const BANK_IDS = [
    "bank.lookup_status",
    "bank.bank_code",
    "bank.bank_name",
    "bank.bic",
    "bank.lookup_source",
    "bank.directory_version",
    "bank.identified_at",
    "bank.identification_origin",
  ];
  const profileBank = async (applicantId: string) =>
    (
      await pool.query(
        `select iban, bank_code, bank_name, bic, bank_lookup_status, bank_lookup_source, bank_directory_version,
                bank_identified_at, bank_identification_origin,
                to_char(bank_identified_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as identified_at_utc
           from public.applicant_profiles where applicant_id = $1`,
        [applicantId],
      )
    ).rows[0];

  // ------------------------------------------------------------------------------------------
  // Catalog versions
  // ------------------------------------------------------------------------------------------
  describe("catalog registry", () => {
    test("all released versions are stored exactly as the TypeScript catalogs; only v1 is bound to legacy callers", async () => {
      const { rows } = await pool.query(
        "select form_version, catalog_canonical, catalog_jcs_sha256, legacy_bound from public.onboarding_form_versions order by form_version",
      );
      expect(rows.map((row) => [row.form_version, row.legacy_bound])).toEqual([
        [FORM_VERSION_2026_10_26_V1, true],
        [FORM_VERSION_2026_10_26_V2, false],
        [FORM_VERSION_2026_11_01_V3, false],
        [FORM_VERSION_2026_11_05_V4, false],
        [FORM_VERSION_2026_12_04_V5, false],
      ]);
      expect(rows[0].catalog_canonical).toBe(catalogCanonicalText(FORM_CATALOG_2026_10_26_V1));
      expect(rows[0].catalog_jcs_sha256).toBe(HASH_V1);
      expect(rows[1].catalog_canonical).toBe(catalogCanonicalText(FORM_CATALOG_2026_10_26_V2));
      expect(rows[1].catalog_jcs_sha256).toBe(HASH_V2);
      // v3 and v4 stay stored exactly as released; v5 is the current catalog.
      expect(rows[2].catalog_canonical).toBe(catalogCanonicalText(FORM_CATALOG_2026_11_01_V3));
      expect(rows[2].catalog_jcs_sha256).toBe(catalogSha256(FORM_CATALOG_2026_11_01_V3));
      expect(rows[3].catalog_canonical).toBe(catalogCanonicalText(FORM_CATALOG_2026_11_05_V4));
      expect(rows[3].catalog_jcs_sha256).toBe(catalogSha256(FORM_CATALOG_2026_11_05_V4));
      expect(rows[4].catalog_canonical).toBe(catalogCanonicalText(CURRENT_FORM_CATALOG));
      expect(rows[4].catalog_jcs_sha256).toBe(catalogSha256(CURRENT_FORM_CATALOG));
      expect(HASH_V1).not.toBe(HASH_V2);
      expect(ONBOARDING_FORM_VERSION).toBe(FORM_VERSION_2026_12_04_V5);
    });

    test("v3 (reworded information_correct) is still submittable by a page rendered before v4 and recorded in the snapshot", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(
        await submitV2(a.applicantId, a.resumeTokenId, {
          p_form_version: FORM_VERSION_2026_11_01_V3,
          p_catalog_sha256: catalogSha256(FORM_CATALOG_2026_11_01_V3),
        }),
      );
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.form_version).toBe(FORM_VERSION_2026_11_01_V3);
      expect(JSON.stringify(row.snapshot)).toContain("Eventuelle Änderungen müssen umgehend der power people GmbH mitgeteilt werden.");
      // The v3 wording and field list: no Steuer-ID follow-up question, the original employment question.
      const fieldIds = (row.snapshot.sections as Array<{ fields: Array<{ id: string }> }>).flatMap((section) => section.fields.map((field) => field.id));
      expect(fieldIds).not.toContain("bank.tax_id_other_employer");
    });

    test("the current catalog is submittable and its snapshot records the new question with the stored answer", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(
        await submitV2(a.applicantId, a.resumeTokenId, {
          p_form_version: ONBOARDING_FORM_VERSION,
          p_catalog_sha256: catalogSha256(CURRENT_FORM_CATALOG),
        }),
      );
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.form_version).toBe(FORM_VERSION_2026_12_04_V5);
      const fields = (row.snapshot.sections as Array<{ fields: Array<{ id: string; label: string }> }>).flatMap((section) => section.fields);
      const ids = fields.map((field) => field.id);
      expect(ids[ids.indexOf("bank.tax_id") + 1]).toBe("bank.tax_id_other_employer");
      const question = fields.find((field) => field.id === "bank.tax_id_other_employer")!;
      expect(question.label).toBe("Haben Sie Ihre Steueridentifikationsnummer bei einem anderen Arbeitgeber abgegeben und werden darüber abgerechnet?");
      expect(question).toMatchObject({ status: "answered", value: false, value_label: "Nein", required: true });
      expect(fields.find((field) => field.id === "employment.has_secondary")!.label).toBe("Üben Sie aktuell eine Nebenbeschäftigung aus?");
    });

    test("the strict entry point accepts exactly the version/hash pairs of released catalogs", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      for (const overrides of [
        { p_catalog_sha256: HASH_V1 }, // v2 name with the v1 hash
        { p_form_version: FORM_VERSION_2026_10_26_V1 }, // v1 name with the v2 hash
        { p_form_version: "2099-01-01-v1" },
        { p_catalog_sha256: "0".repeat(64) },
      ]) {
        const refused = await submitV2(a.applicantId, a.resumeTokenId, overrides);
        expect(refused.error?.hint).toBe("catalog_mismatch");
      }
      expect(await countSubmissions(a.applicantId)).toBe(0);
      // v1 stays submittable (older application builds that still render it).
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId, { p_form_version: FORM_VERSION_2026_10_26_V1, p_catalog_sha256: HASH_V1 }));
      expect((await loadSubmission(a.applicantId))!.form_version).toBe(FORM_VERSION_2026_10_26_V1);
    });

    test("a submission cannot switch catalog versions: a replay with another version changes nothing", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const first = (await loadSubmission(a.applicantId))!;
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId, { p_form_version: FORM_VERSION_2026_10_26_V1, p_catalog_sha256: HASH_V1 }));
      expectRpcSuccess(await submitLegacy(a.applicantId));
      const second = (await loadSubmission(a.applicantId))!;
      expect(second.form_version).toBe(FORM_VERSION_2026_10_26_V2);
      expect(second.snapshot_sha256).toBe(first.snapshot_sha256);
      expect(await countSubmissions(a.applicantId)).toBe(1);
    });

    test("the recorded version is the one the strict call named, and the snapshot carries that catalog's hash", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.form_version).toBe(FORM_VERSION_2026_10_26_V2);
      expect(row.snapshot.form_version).toBe(FORM_VERSION_2026_10_26_V2);
      expect(row.snapshot.catalog_sha256).toBe(HASH_V2);
      expect(row.evidence_level).toBe("confirmed");
    });
  });

  // ------------------------------------------------------------------------------------------
  // The four situations
  // ------------------------------------------------------------------------------------------
  describe("bank facts in a v2 snapshot", () => {
    test("identified German bank: name, BIC, code, source, directory edition, time and origin are the stored values", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const stored = await profileBank(a.applicantId);
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;

      expect(fieldOf(snapshot, "bank.lookup_status")).toMatchObject({ status: "derived", value: "identified", value_label: "Bank erkannt" });
      expect(fieldOf(snapshot, "bank.bank_code")).toMatchObject({ status: "derived", value: "37040044", label: "Bankleitzahl" });
      expect(fieldOf(snapshot, "bank.bank_name")).toMatchObject({ status: "derived", value: "Commerzbank", label: "Bank" });
      expect(fieldOf(snapshot, "bank.bic")).toMatchObject({ status: "derived", value: "COBADEFFXXX", label: "BIC" });
      expect(fieldOf(snapshot, "bank.lookup_source")).toMatchObject({ value: "bundesbank_blz", value_label: "Deutsche Bundesbank, Bankleitzahlendatei" });
      expect(fieldOf(snapshot, "bank.directory_version")).toMatchObject({ value: DIRECTORY_VERSION });
      expect(fieldOf(snapshot, "bank.identified_at").value).toBe(stored.identified_at_utc);
      expect(fieldOf(snapshot, "bank.identification_origin")).toMatchObject({
        value: "applicant_step",
        value_label: "Beim Speichern der Bankangaben ermittelt",
      });
      // The pair belongs together: the snapshot's IBAN and the stored identification describe the same bank code.
      expect(fieldOf(snapshot, "bank.iban").value.replace(/\s/g, "").slice(4, 12)).toBe(fieldOf(snapshot, "bank.bank_code").value);
    });

    test("identified bank whose BIC the directory does not publish: the BIC reads 'Nicht veröffentlicht', never an invented value", async () => {
      const a = await applicant(COMMERZBANK_IBAN, { ...COMMERZBANK, bic: null });
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(fieldOf(snapshot, "bank.bank_name")).toMatchObject({ status: "derived", value: "Commerzbank" });
      expect(fieldOf(snapshot, "bank.bic")).toMatchObject({ status: "not_answered", empty_label: "Nicht veröffentlicht" });
      expect(fieldOf(snapshot, "bank.bic")).not.toHaveProperty("value", expect.stringMatching(/./));
    });

    test("German IBAN of an unknown bank: 'not found' is recorded, no bank name or BIC exists", async () => {
      const a = await applicant(UNKNOWN_BLZ_IBAN, UNKNOWN_BANK);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(fieldOf(snapshot, "bank.lookup_status")).toMatchObject({ value: "not_found", value_label: "Bank nicht automatisch erkannt" });
      for (const id of ["bank.bank_code", "bank.bank_name", "bank.bic"]) {
        expect(fieldOf(snapshot, id).status, id).toBe("not_applicable");
        expect(fieldOf(snapshot, id)).not.toHaveProperty("value");
      }
      expect(fieldOf(snapshot, "bank.directory_version").value).toBe(DIRECTORY_VERSION);
    });

    test("foreign IBAN: 'not applicable' is recorded, nothing is invented", async () => {
      const a = await applicant(FOREIGN_IBAN, FOREIGN);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(fieldOf(snapshot, "bank.lookup_status")).toMatchObject({ value: "not_applicable", value_label: "Nicht ermittelt (nur für deutsche IBANs)" });
      for (const id of ["bank.bank_code", "bank.bank_name", "bank.bic"]) {
        expect(fieldOf(snapshot, id).status, id).toBe("not_applicable");
      }
      expect(fieldOf(snapshot, "bank.iban").value).toBe(FOREIGN_IBAN);
    });

    test("no identification stored (a draft that predates BANK-02, submitted directly): 'not recorded', the submission still succeeds", async () => {
      const a = await applicant(COMMERZBANK_IBAN); // IBAN saved without any identification
      expect((await profileBank(a.applicantId)).bank_lookup_status).toBeNull();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(fieldOf(snapshot, "bank.lookup_status")).toMatchObject({ status: "not_answered", empty_label: "nicht erfasst" });
      for (const id of BANK_IDS.slice(1)) {
        expect(fieldOf(snapshot, id).status, id).toBe("not_applicable");
      }
      expect((await loadSubmission(a.applicantId))!.snapshot_canonical).not.toMatch(/Commerzbank|COBADEFF/);
    });

    test("a stored identification that does not describe the IBAN is never attached to it", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      // Force a pair the binding trigger would never allow (triggers disabled for this session only).
      const connection = await pool.connect();
      try {
        await connection.query("begin");
        await connection.query("set local session_replication_role = replica");
        await connection.query("update public.applicant_profiles set bank_code = '12030000', bank_name = 'Andere Bank' where applicant_id = $1", [a.applicantId]);
        await connection.query("commit");
      } finally {
        connection.release();
      }
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const row = (await loadSubmission(a.applicantId))!;
      expect(fieldOf(row.snapshot, "bank.lookup_status").status).toBe("not_answered");
      expect(row.snapshot_canonical).not.toMatch(/Andere Bank|Commerzbank/);
    });

    test("the evidence never changes afterwards: a newer directory edition or a corrected bank does not touch it", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const before = (await loadSubmission(a.applicantId))!;
      await pool.query(
        "update public.applicant_profiles set bank_name = 'Umbenannte Bank', bank_directory_version = '2027-03-01', iban = $2 where applicant_id = $1",
        [a.applicantId, DKB_IBAN],
      );
      const after = (await loadSubmission(a.applicantId))!;
      expect(after.snapshot_canonical).toBe(before.snapshot_canonical);
      expect(after.snapshot_sha256).toBe(before.snapshot_sha256);
      expect(fieldOf(after.snapshot, "bank.bank_name").value).toBe("Commerzbank");
      expect(fieldOf(after.snapshot, "bank.directory_version").value).toBe(DIRECTORY_VERSION);
    });

    test("timestamps are rendered in UTC whatever the session time zone is", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const connection = await pool.connect();
      try {
        await connection.query("begin");
        await connection.query("set local timezone = 'Asia/Tokyo'");
        const { rows } = await connection.query(
          `select public.internal_build_submission_snapshot($1, $2, now(), true, true, false, $3, null, 'legacy_unconfirmed') as s`,
          [a.applicantId, FORM_VERSION_2026_10_26_V2, PRIVACY_NOTICE_VERSION],
        );
        const stored = await profileBank(a.applicantId);
        expect(fieldOf(rows[0].s, "bank.identified_at").value).toBe(stored.identified_at_utc);
        expect(rows[0].s.submitted_at).toMatch(/Z$/);
      } finally {
        await connection.query("rollback");
        connection.release();
      }
    });

    test("a v2 snapshot differs from the v1 snapshot of the same applicant data only by the bank facts", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const connection = await pool.connect();
      try {
        await connection.query("begin");
        const v1 = (await connection.query(`select public.internal_build_submission_snapshot($1, $2, now(), true, true, false, $3, null, 'legacy_unconfirmed') as s`, [a.applicantId, FORM_VERSION_2026_10_26_V1, PRIVACY_NOTICE_VERSION])).rows[0].s;
        const v2 = (await connection.query(`select public.internal_build_submission_snapshot($1, $2, now(), true, true, false, $3, null, 'legacy_unconfirmed') as s`, [a.applicantId, FORM_VERSION_2026_10_26_V2, PRIVACY_NOTICE_VERSION])).rows[0].s;
        const strip = (snapshot: Json) =>
          fieldsOf(snapshot).filter((field) => !BANK_IDS.includes(field.id));
        expect(strip(v2)).toEqual(strip(v1));
        expect(fieldsOf(v1).map((f) => f.id)).not.toContain("bank.bank_name");
        expect(fieldsOf(v2).map((f) => f.id)).toEqual(
          FORM_CATALOG_2026_10_26_V2.sections.flatMap((section) => section.fields).map((field: CatalogField) => field.id),
        );
        expect(v2.declarations).toEqual(v1.declarations); // no declaration was reworded
        expect(v2.privacy_notice).toEqual(v1.privacy_notice);
      } finally {
        await connection.query("rollback");
        connection.release();
      }
    });
  });

  // ------------------------------------------------------------------------------------------
  // Legacy callers keep working and keep v1 evidence
  // ------------------------------------------------------------------------------------------
  describe("legacy five-argument submissions", () => {
    test("stay on catalog v1 without bank facts, whatever is stored, and are labelled legacy_unconfirmed", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submitLegacy(a.applicantId));
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.form_version).toBe(FORM_VERSION_2026_10_26_V1);
      expect(row.evidence_level).toBe("legacy_unconfirmed");
      expect(fieldsOf(row.snapshot).map((field) => field.id)).not.toEqual(expect.arrayContaining(["bank.bank_name"]));
      expect(row.snapshot_canonical).not.toMatch(/Commerzbank|COBADEFF/);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Origin of the stored identification
  // ------------------------------------------------------------------------------------------
  describe("identification origin", () => {
    test("the bank step records origin 'applicant_step'; none without an identification", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expect((await profileBank(a.applicantId)).bank_identification_origin).toBe("applicant_step");
      expectRpcSuccess(await saveBank(a.applicantId, COMMERZBANK_IBAN, null));
      const cleared = await profileBank(a.applicantId);
      expect(cleared.bank_lookup_status).toBeNull();
      expect(cleared.bank_identification_origin).toBeNull();
    });

    test("an origin never outlives its identification: another bank clears both, the same bank keeps both", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      await pool.query("update public.applicant_profiles set iban = 'DE62370400440532013001' where applicant_id = $1", [a.applicantId]); // same BLZ
      expect(await profileBank(a.applicantId)).toMatchObject({ bank_lookup_status: "identified", bank_identification_origin: "applicant_step" });
      await pool.query("update public.applicant_profiles set iban = $2 where applicant_id = $1", [a.applicantId, DKB_IBAN]); // other bank
      expect(await profileBank(a.applicantId)).toMatchObject({ bank_lookup_status: null, bank_identification_origin: null, bank_name: null });
    });

    test("the table refuses an origin without an identification and unknown origins", async () => {
      const a = await applicant(COMMERZBANK_IBAN); // no identification
      // The binding trigger would clear it first; disable triggers to prove the CHECK itself.
      const connection = await pool.connect();
      try {
        await connection.query("begin");
        await connection.query("set local session_replication_role = replica");
        await expect(
          connection.query("update public.applicant_profiles set bank_identification_origin = 'applicant_step' where applicant_id = $1", [a.applicantId]),
        ).rejects.toThrow(/bank_origin_needs_identification/);
      } finally {
        await connection.query("rollback");
        connection.release();
      }
      // With the trigger active an origin without an identification is simply cleared ...
      await pool.query("update public.applicant_profiles set bank_identification_origin = 'applicant_step' where applicant_id = $1", [a.applicantId]);
      expect((await profileBank(a.applicantId)).bank_identification_origin).toBeNull();
      // ... and an unknown origin value is refused by the table itself.
      const identified = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const other = await pool.connect();
      try {
        await other.query("begin");
        await other.query("set local session_replication_role = replica");
        await expect(
          other.query("update public.applicant_profiles set bank_identification_origin = 'somewhere' where applicant_id = $1", [identified.applicantId]),
        ).rejects.toThrow(/origin_check/);
      } finally {
        await other.query("rollback");
        other.release();
      }
    });
  });

  // ------------------------------------------------------------------------------------------
  // derive_missing_bank_identification: legacy drafts, stale results, concurrency, authorization
  // ------------------------------------------------------------------------------------------
  describe("derive_missing_bank_identification", () => {
    const derive = (applicantId: string, identification: Identification, client_ = client) =>
      client_.rpc("derive_missing_bank_identification", {
        p_applicant_id: applicantId,
        p_bank_code: identification.code,
        p_bank_name: identification.name,
        p_bic: identification.bic,
        p_bank_lookup_status: identification.status,
        p_bank_directory_version: DIRECTORY_VERSION,
      });

    test("fills a missing identification with origin 'derived_at_submission' and the evidence says so", async () => {
      const a = await applicant(COMMERZBANK_IBAN); // pre-BANK-02 draft
      expect(expectRpcSuccess(await derive(a.applicantId, COMMERZBANK))).toBe("identified");
      expect(await profileBank(a.applicantId)).toMatchObject({
        bank_name: "Commerzbank",
        bank_lookup_status: "identified",
        bank_identification_origin: "derived_at_submission",
        bank_directory_version: DIRECTORY_VERSION,
      });
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(fieldOf(snapshot, "bank.bank_name").value).toBe("Commerzbank");
      expect(fieldOf(snapshot, "bank.identification_origin")).toMatchObject({
        value: "derived_at_submission",
        value_label: "Bei der Einreichung aus der gespeicherten IBAN ermittelt",
      });
    });

    test("derives 'not found' and 'not applicable' as well", async () => {
      const german = await applicant(UNKNOWN_BLZ_IBAN);
      expect(expectRpcSuccess(await derive(german.applicantId, UNKNOWN_BANK))).toBe("not_found");
      const foreign = await applicant(FOREIGN_IBAN);
      expect(expectRpcSuccess(await derive(foreign.applicantId, FOREIGN))).toBe("not_applicable");
    });

    test("never replaces an existing identification (what the applicant saw stays; no newer edition is applied)", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const before = await profileBank(a.applicantId);
      expect(expectRpcSuccess(await derive(a.applicantId, { ...COMMERZBANK, name: "Neuer Name" }))).toBe("identified");
      expect(await profileBank(a.applicantId)).toEqual(before);
    });

    test("a result that does not describe the IBAN stored right now writes nothing (stale result after an IBAN correction)", async () => {
      const a = await applicant(COMMERZBANK_IBAN);
      // The IBAN was corrected after the server read it; the result still belongs to the old IBAN.
      expectRpcSuccess(await saveValidBankDetails(client, a.applicantId, { iban: DKB_IBAN }));
      const result = await derive(a.applicantId, COMMERZBANK);
      expect(result.error).toBeNull();
      expect(result.data).toBeNull();
      expect(await profileBank(a.applicantId)).toMatchObject({ iban: DKB_IBAN, bank_lookup_status: null, bank_name: null });
      // The correct result for the current IBAN is accepted.
      expect(expectRpcSuccess(await derive(a.applicantId, DKB))).toBe("identified");
    });

    test("a foreign result cannot be stored for a German IBAN and vice versa", async () => {
      const a = await applicant(COMMERZBANK_IBAN);
      expect((await derive(a.applicantId, FOREIGN)).data).toBeNull();
      expect((await derive(a.applicantId, UNKNOWN_BANK)).data).toBeNull();
      expect((await profileBank(a.applicantId)).bank_lookup_status).toBeNull();
    });

    test("an applicant who is no longer in progress is left untouched", async () => {
      const a = await applicant(COMMERZBANK_IBAN);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId)); // submitted without identification
      const result = await derive(a.applicantId, COMMERZBANK);
      expect(result.error).toBeNull();
      expect(result.data).toBeNull();
      expect((await profileBank(a.applicantId)).bank_lookup_status).toBeNull();
    });

    test("input validation and authorization", async () => {
      const a = await applicant(COMMERZBANK_IBAN);
      expectRpcError(await derive(a.applicantId, { ...COMMERZBANK, status: "guessed" as never }), "P0004");
      expectRpcError(await derive(randomUUID(), COMMERZBANK), "P0002");
      expectPermissionDenied(await derive(a.applicantId, COMMERZBANK, anon));
      const authenticated = createTestAnonClient();
      expectPermissionDenied(await derive(a.applicantId, COMMERZBANK, authenticated));
      expect((await profileBank(a.applicantId)).bank_lookup_status).toBeNull();
    });

    test("two derivations at once store exactly one identification", async () => {
      const a = await applicant(COMMERZBANK_IBAN);
      const [one, two] = await Promise.all([derive(a.applicantId, COMMERZBANK), derive(a.applicantId, { ...COMMERZBANK, name: "Zweite Variante" })]);
      expect(one.error).toBeNull();
      expect(two.error).toBeNull();
      const stored = await profileBank(a.applicantId);
      expect(stored.bank_lookup_status).toBe("identified");
      expect(["Commerzbank", "Zweite Variante"]).toContain(stored.bank_name);
      expect(stored.bank_identification_origin).toBe("derived_at_submission");
    });

    test("concurrent IBAN correction and derivation never leave an identification of the wrong IBAN", async () => {
      for (let round = 0; round < 8; round += 1) {
        const a = await applicant(COMMERZBANK_IBAN);
        await Promise.all([
          derive(a.applicantId, COMMERZBANK),
          saveValidBankDetails(client, a.applicantId, { iban: DKB_IBAN }),
        ]);
        const stored = await profileBank(a.applicantId);
        expect(stored.iban).toBe(DKB_IBAN);
        if (stored.bank_lookup_status !== null) {
          // Only possible if the derivation ran and was then cleared/kept consistently: never the old bank.
          expect(stored.bank_code).toBe("12030000");
        }
        expect(stored.bank_name).not.toBe("Commerzbank");
      }
    });

    test("an IBAN correction racing a submission yields a snapshot whose bank facts match the submitted IBAN", async () => {
      for (let round = 0; round < 6; round += 1) {
        const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
        const [, submitted] = await Promise.all([
          saveBank(a.applicantId, DKB_IBAN, DKB),
          submitV2(a.applicantId, a.resumeTokenId),
        ]);
        const row = await loadSubmission(a.applicantId);
        if (submitted.error) {
          expect(row).toBeUndefined(); // the correction won: the applicant was no longer in progress
          continue;
        }
        const iban = fieldOf(row!.snapshot, "bank.iban").value as string;
        const code = fieldOf(row!.snapshot, "bank.bank_code").value as string;
        expect(iban.slice(4, 12)).toBe(code); // the submitted IBAN and its bank belong together
      }
    });
  });

  // ------------------------------------------------------------------------------------------
  // Authorization of the submission itself
  // ------------------------------------------------------------------------------------------
  describe("submission authorization and consistency", () => {
    test("another applicant's session cannot submit this applicant", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const b = await applicant(DKB_IBAN, DKB);
      const refused = await submitV2(a.applicantId, b.resumeTokenId);
      expect(refused.error?.hint).toBe("session_changed");
      expect(await countSubmissions(a.applicantId)).toBe(0);
      const { data } = await client.from("applicants").select("status").eq("id", a.applicantId).single();
      expect(data?.status).toBe("in_progress");
    });

    test("anonymous callers cannot submit", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectPermissionDenied(
        await anon.rpc("submit_applicant_onboarding_v2", {
          p_applicant_id: a.applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
          p_form_version: FORM_VERSION_2026_10_26_V2,
          p_catalog_sha256: HASH_V2,
          p_session_resume_token_id: a.resumeTokenId,
        }),
      );
    });

    test("incomplete mandatory information still blocks the submission and writes no evidence", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      await pool.query("update public.applicant_profiles set last_name = null where applicant_id = $1", [a.applicantId]);
      expectRpcError(await submitV2(a.applicantId, a.resumeTokenId), "P0004");
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });

    test("a missing bank identification never blocks an otherwise valid submission", async () => {
      for (const iban of [COMMERZBANK_IBAN, UNKNOWN_BLZ_IBAN, FOREIGN_IBAN]) {
        const a = await applicant(iban);
        expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
        expect(await countSubmissions(a.applicantId)).toBe(1);
      }
    });

    test("concurrent strict submissions produce exactly one snapshot with one catalog version", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const results = await Promise.all([
        submitV2(a.applicantId, a.resumeTokenId),
        submitV2(a.applicantId, a.resumeTokenId),
        submitV2(a.applicantId, a.resumeTokenId, { p_form_version: FORM_VERSION_2026_10_26_V1, p_catalog_sha256: HASH_V1 }),
      ]);
      expect(results.filter((result) => result.error === null).length).toBeGreaterThanOrEqual(2);
      expect(await countSubmissions(a.applicantId)).toBe(1);
      const row = (await loadSubmission(a.applicantId))!;
      expect(sha256Hex(row.snapshot_canonical)).toBe(row.snapshot_sha256);
    });

    test("snapshots stay immutable", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      await expect(
        pool.query("update public.applicant_submissions set snapshot_canonical = '{}' where applicant_id = $1", [a.applicantId]),
      ).rejects.toThrow(/immutable/);
      await expect(pool.query("delete from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
    });
  });
});
