import { randomUUID } from "node:crypto";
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
import { FORM_CATALOG_2026_10_26_V2, FORM_VERSION_2026_10_26_V2 } from "@/lib/onboarding/form-catalog";
import { catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";
import { reviewFingerprint } from "@/lib/applicants/review-fingerprint";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// EIN-01C migration 20261028090000: the strict submit refuses to record bank information that
// changed after the Review page was rendered, atomically with the snapshot. All data is synthetic.

test.runIf(process.env.CI === "true" && !hasIsolatedTestEnvironment)(
  "EIN-01C review-guard tests must not be skipped in CI: TEST_ENVIRONMENT is not 'true'",
  () => {
    throw new Error("CI did not provide the isolated test database (TEST_ENVIRONMENT !== 'true')");
  },
);

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const HASH_V2 = catalogSha256(FORM_CATALOG_2026_10_26_V2);
const COMMERZBANK_IBAN = "DE89370400440532013000"; // BLZ 37040044
const DKB_IBAN = "DE02120300000000202051"; // BLZ 12030000
const HOLDER = "Max Mustermann";
const DIRECTORY_VERSION = "2026-09-07";

type Identification = { code: string | null; name: string | null; bic: string | null; status: string };
const COMMERZBANK: Identification = { code: "37040044", name: "Commerzbank", bic: "COBADEFFXXX", status: "identified" };
const DKB: Identification = { code: "12030000", name: "Deutsche Kreditbank Berlin", bic: "BYLADEM1001", status: "identified" };

describe.skipIf(!hasIsolatedTestEnvironment)("reviewed-bank guard of the strict submission (EIN-01C)", () => {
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
  function saveBank(applicantId: string, iban: string, identification: Identification | null, holder = HOLDER, version = DIRECTORY_VERSION) {
    return client.rpc("update_bank_details", {
      p_applicant_id: applicantId,
      p_account_holder: holder,
      p_iban: iban,
      p_tax_id: null,
      p_tax_id_provided_to_other_employer: false,
      p_social_security_number: null,
      p_bank_code: identification?.code ?? null,
      p_bank_name: identification?.name ?? null,
      p_bic: identification?.bic ?? null,
      p_bank_lookup_status: identification?.status ?? null,
      p_bank_directory_version: identification ? version : null,
    });
  }

  async function applicant(iban: string, identification: Identification | null) {
    const created = await createSyntheticApplicant(client);
    tracker.track(created.applicantId);
    const id = created.applicantId;
    expectRpcSuccess(await saveValidPersonalData(client, id, { nationality: "Deutschland" }));
    expectRpcSuccess(await saveValidAddress(client, id));
    expectRpcSuccess(await saveValidEmploymentV2(client, id, { desiredStartDate: "2027-01-01" }));
    if (identification === null) {
      expectRpcSuccess(await saveValidBankDetails(client, id, { iban, accountHolder: HOLDER }));
    } else {
      expectRpcSuccess(await saveBank(id, iban, identification));
    }
    expectRpcSuccess(await saveValidAdditionalInfo(client, id));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));
    return created;
  }

  /** What the Review page fingerprints: holder + IBAN, and status + bank name + BIC. */
  const reviewed = (iban: string, facts: Identification | null, holder = HOLDER) => ({
    account: reviewFingerprint([holder, iban]),
    bank: reviewFingerprint(facts ? [facts.status, facts.name, facts.bic] : [null, null, null]),
  });

  const submit = (
    applicantId: string,
    resumeTokenId: string,
    fingerprints: { account: string | null; bank: string | null } | null,
    overrides: Record<string, unknown> = {},
  ) =>
    client.rpc("submit_applicant_onboarding_v2", {
      p_applicant_id: applicantId,
      p_information_correct: true,
      p_privacy_notice_acknowledged: true,
      p_document_authenticity_confirmed: false,
      p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
      p_form_version: FORM_VERSION_2026_10_26_V2,
      p_catalog_sha256: HASH_V2,
      p_session_resume_token_id: resumeTokenId,
      ...(fingerprints ? { p_reviewed_account_sha256: fingerprints.account, p_reviewed_bank_sha256: fingerprints.bank } : {}),
      ...overrides,
    });

  const countSubmissions = async (applicantId: string) =>
    Number((await pool.query("select count(*) from public.applicant_submissions where applicant_id = $1", [applicantId])).rows[0].count);
  const statusOf = async (applicantId: string) =>
    (await pool.query("select status from public.applicants where id = $1", [applicantId])).rows[0].status as string;
  const snapshotOf = async (applicantId: string): Promise<Json> =>
    (await pool.query("select snapshot from public.applicant_submissions where applicant_id = $1", [applicantId])).rows[0]?.snapshot;
  const fieldOf = (snapshot: Json, id: string): Json =>
    snapshot.sections.flatMap((section: Json) => section.fields).find((field: Json) => field.id === id);

  const expectOutdated = async (result: Awaited<ReturnType<typeof submit>>, applicantId: string) => {
    expect(result.error?.code).toBe("P0003");
    expect(result.error?.hint).toBe("review_outdated");
    expect(await countSubmissions(applicantId)).toBe(0);
    expect(await statusOf(applicantId)).toBe("in_progress");
  };

  // ------------------------------------------------------------------------------------------
  // The two implementations of the fingerprint are the same function
  // ------------------------------------------------------------------------------------------
  describe("fingerprint contract between TypeScript and SQL", () => {
    const CASES: (string | null)[][] = [
      ["Max Mustermann", "DE89370400440532013000"],
      ["Müller-Lüdenscheidt", null],
      [null, null, null],
      ["", "x"],
      ["A😀B", "日本語"],
      ["a|b", "c"],
      ["identified", "Commerzbank", null],
      ["  führende und folgende Leerzeichen  ", "tab\there", "new\nline"],
    ];

    test.each(CASES)("TypeScript and SQL agree for %j", async (...values) => {
      const { rows } = await pool.query("select public.internal_review_fingerprint($1::text[]) as fp", [values]);
      expect(rows[0].fp).toBe(reviewFingerprint(values));
    });

    test("an empty array hashes the empty text on both sides", async () => {
      const { rows } = await pool.query("select public.internal_review_fingerprint(array[]::text[]) as fp");
      expect(rows[0].fp).toBe(reviewFingerprint([]));
    });

    test("the helper is not callable by any client role", async () => {
      expectPermissionDenied(await client.rpc("internal_review_fingerprint", { p_values: ["x"] }));
      expectPermissionDenied(await anon.rpc("internal_review_fingerprint", { p_values: ["x"] }));
    });
  });

  // ------------------------------------------------------------------------------------------
  // What is accepted
  // ------------------------------------------------------------------------------------------
  describe("a submission of exactly what was shown", () => {
    test("stored identification: accepted, snapshot records the stored facts and origin applicant_step", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, fp));
      const snapshot = await snapshotOf(a.applicantId);
      expect(fieldOf(snapshot, "bank.bank_name").value).toBe("Commerzbank");
      expect(fieldOf(snapshot, "bank.identification_origin").value).toBe("applicant_step");
    });

    test("draft saved before BANK-02: the page showed the derived bank, the server derives the same facts, accepted, origin derived_at_submission", async () => {
      const a = await applicant(COMMERZBANK_IBAN, null);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK); // what the Review page derived live and showed
      // The submit path derives the missing identification first (ensureBankIdentification) ...
      expectRpcSuccess(
        await client.rpc("derive_missing_bank_identification", {
          p_applicant_id: a.applicantId,
          p_bank_code: COMMERZBANK.code,
          p_bank_name: COMMERZBANK.name,
          p_bic: COMMERZBANK.bic,
          p_bank_lookup_status: COMMERZBANK.status,
          p_bank_directory_version: DIRECTORY_VERSION,
        }),
      );
      // ... then submits with the fingerprints of the page.
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, fp));
      const snapshot = await snapshotOf(a.applicantId);
      expect(fieldOf(snapshot, "bank.identification_origin").value).toBe("derived_at_submission");
      expect(fieldOf(snapshot, "bank.bank_name").value).toBe("Commerzbank");
    });

    test("the same facts from another directory edition are accepted and the snapshot keeps the edition actually stored", async () => {
      const a = await applicant(COMMERZBANK_IBAN, null);
      expectRpcSuccess(await saveBank(a.applicantId, COMMERZBANK_IBAN, COMMERZBANK, HOLDER, "2027-03-01"));
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, reviewed(COMMERZBANK_IBAN, COMMERZBANK)));
      expect(fieldOf(await snapshotOf(a.applicantId), "bank.directory_version").value).toBe("2027-03-01");
    });

    test("no identification could be derived: the submission still succeeds and the evidence says 'not recorded'", async () => {
      const a = await applicant(COMMERZBANK_IBAN, null); // the derivation failed, nothing is stored
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, reviewed(COMMERZBANK_IBAN, COMMERZBANK)));
      const snapshot = await snapshotOf(a.applicantId);
      expect(fieldOf(snapshot, "bank.lookup_status")).toMatchObject({ status: "not_answered", empty_label: "nicht erfasst" });
      expect(JSON.stringify(snapshot)).not.toContain("Commerzbank");
    });
  });

  // ------------------------------------------------------------------------------------------
  // What is refused
  // ------------------------------------------------------------------------------------------
  describe("bank information that changed after the Review page was rendered", () => {
    test("the IBAN was corrected in another tab", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK); // page rendered here
      expectRpcSuccess(await saveBank(a.applicantId, DKB_IBAN, DKB)); // corrected afterwards
      await expectOutdated(await submit(a.applicantId, a.resumeTokenId, fp), a.applicantId);
    });

    test("an IBAN of the same bank with other digits is a different IBAN", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await saveBank(a.applicantId, "DE62370400440532013001", COMMERZBANK));
      await expectOutdated(await submit(a.applicantId, a.resumeTokenId, fp), a.applicantId);
    });

    test("the account holder was changed", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await saveBank(a.applicantId, COMMERZBANK_IBAN, COMMERZBANK, "Erika Mustermann"));
      await expectOutdated(await submit(a.applicantId, a.resumeTokenId, fp), a.applicantId);
    });

    test("the stored bank facts differ from what was shown (a newer directory edition named the bank differently)", async () => {
      const a = await applicant(COMMERZBANK_IBAN, null);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK); // the page derived and showed 'Commerzbank'
      expectRpcSuccess(await saveBank(a.applicantId, COMMERZBANK_IBAN, { ...COMMERZBANK, name: "Commerzbank AG (neu)" }, HOLDER, "2027-03-01"));
      await expectOutdated(await submit(a.applicantId, a.resumeTokenId, fp), a.applicantId);
    });

    test("a changed BIC is a change", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await saveBank(a.applicantId, COMMERZBANK_IBAN, { ...COMMERZBANK, bic: null }));
      await expectOutdated(await submit(a.applicantId, a.resumeTokenId, fp), a.applicantId);
    });

    test("after the refusal the corrected page (new fingerprints) submits", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const stale = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await saveBank(a.applicantId, DKB_IBAN, DKB));
      await expectOutdated(await submit(a.applicantId, a.resumeTokenId, stale), a.applicantId);
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, reviewed(DKB_IBAN, DKB)));
      const snapshot = await snapshotOf(a.applicantId);
      expect(fieldOf(snapshot, "bank.bank_name").value).toBe("Deutsche Kreditbank Berlin");
      expect(fieldOf(snapshot, "bank.iban").value).toBe(DKB_IBAN);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Compatibility, idempotency, authorization
  // ------------------------------------------------------------------------------------------
  describe("compatibility and safety", () => {
    test("without fingerprints there is no guard (direct callers and earlier tests keep working)", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, null));
    });

    test("only one fingerprint is an incomplete request, refused before anything is written", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      for (const partial of [{ account: fp.account, bank: null }, { account: null, bank: fp.bank }]) {
        const result = await submit(a.applicantId, a.resumeTokenId, null, {
          p_reviewed_account_sha256: partial.account,
          p_reviewed_bank_sha256: partial.bank,
        });
        expect(result.error?.code).toBe("P0004");
        expect(result.error?.hint).toBe("review_evidence_incomplete");
      }
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });

    test("a replay for an already submitted applicant is idempotent whatever fingerprints it carries", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, reviewed(COMMERZBANK_IBAN, COMMERZBANK)));
      const before = (await pool.query("select snapshot_sha256 from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rows[0];
      expectRpcSuccess(await submit(a.applicantId, a.resumeTokenId, reviewed(DKB_IBAN, DKB)));
      expect(await countSubmissions(a.applicantId)).toBe(1);
      expect((await pool.query("select snapshot_sha256 from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rows[0]).toEqual(before);
    });

    test("the other refusals keep their meaning: unknown applicant, wrong catalog, another session", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      expectRpcError(await submit(randomUUID(), randomUUID(), fp), "P0002");
      expect((await submit(a.applicantId, a.resumeTokenId, fp, { p_catalog_sha256: "0".repeat(64) })).error?.hint).toBe("catalog_mismatch");
      expect((await submit(a.applicantId, randomUUID(), fp)).error?.hint).toBe("session_changed");
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });

    test("an incomplete profile is still refused with its own error before any evidence", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      await pool.query("update public.applicant_profiles set last_name = null where applicant_id = $1", [a.applicantId]);
      expectRpcError(await submit(a.applicantId, a.resumeTokenId, reviewed(COMMERZBANK_IBAN, COMMERZBANK)), "P0004");
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });

    test("the evidence requirement of the 8-argument form is unchanged", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      for (const overrides of [{ p_form_version: null }, { p_catalog_sha256: null }, { p_session_resume_token_id: null }]) {
        const result = await submit(a.applicantId, a.resumeTokenId, reviewed(COMMERZBANK_IBAN, COMMERZBANK), overrides);
        expect(result.error?.hint).toBe("evidence_required");
      }
    });

    test("anonymous callers cannot submit, with or without fingerprints", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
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
          p_reviewed_account_sha256: fp.account,
          p_reviewed_bank_sha256: fp.bank,
        }),
      );
    });

    test("only the 10-argument v2 exists; the function is SECURITY DEFINER, search_path empty, service_role only", async () => {
      const { rows } = await pool.query(
        `select p.oid::regprocedure::text as sig, p.prosecdef, (p.proconfig = array['search_path=""']) as pinned,
                has_function_privilege('service_role', p.oid, 'EXECUTE') as srv,
                has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_grant
           from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'submit_applicant_onboarding_v2'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].sig).toBe(
        "submit_applicant_onboarding_v2(uuid,boolean,boolean,boolean,text,text,text,uuid,text,text)",
      );
      expect(rows[0]).toMatchObject({ prosecdef: true, pinned: true, srv: true, anon: false, auth: false, public_grant: false });
    });
  });

  // ------------------------------------------------------------------------------------------
  // Concurrency: a correction racing the submission
  // ------------------------------------------------------------------------------------------
  describe("concurrent IBAN correction", () => {
    test("whichever wins, the recorded IBAN and bank are always the ones that were reviewed", async () => {
      let accepted = 0;
      let refused = 0;
      for (let round = 0; round < 12; round += 1) {
        const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
        const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
        const [, result] = await Promise.all([saveBank(a.applicantId, DKB_IBAN, DKB), submit(a.applicantId, a.resumeTokenId, fp)]);
        const snapshot = await snapshotOf(a.applicantId);
        if (result.error === null) {
          accepted += 1;
          // The submission won the lock: it recorded exactly the reviewed information ...
          expect(fieldOf(snapshot, "bank.iban").value).toBe(COMMERZBANK_IBAN);
          expect(fieldOf(snapshot, "bank.bank_name").value).toBe("Commerzbank");
        } else {
          refused += 1;
          // ... or the correction won: the stale page is refused (review_outdated) or the applicant
          // is no longer in progress; in no case is anything recorded.
          expect(["review_outdated", undefined]).toContain(result.error.hint ?? undefined);
          expect(snapshot).toBeUndefined();
        }
      }
      expect(accepted + refused).toBe(12);
    });

    test("two simultaneous submissions of the same page record one snapshot", async () => {
      const a = await applicant(COMMERZBANK_IBAN, COMMERZBANK);
      const fp = reviewed(COMMERZBANK_IBAN, COMMERZBANK);
      const results = await Promise.all([submit(a.applicantId, a.resumeTokenId, fp), submit(a.applicantId, a.resumeTokenId, fp)]);
      expect(results.every((result) => result.error === null)).toBe(true);
      expect(await countSubmissions(a.applicantId)).toBe(1);
    });
  });
});
