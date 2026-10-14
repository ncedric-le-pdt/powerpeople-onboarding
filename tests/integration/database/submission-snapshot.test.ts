import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import {
  createTestAnonClient,
  createTestDatabasePool,
  createTestServiceRoleClient,
  setApplicantStatusForTest,
} from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  berlinTodayForTest,
  createSyntheticApplicant,
  saveValidAdditionalInfo,
  saveValidAddress,
  saveValidBankDetails,
  saveValidEmploymentV2,
  saveValidPersonalData,
  uploadDocumentOfTypeForTest,
  type EmploymentV2Overrides,
} from "../../helpers/applicant-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { insertPipelineReadyInboundRow } from "../../helpers/zvoove-inbound-fixtures";
import {
  FORM_CATALOG_2026_10_26_V1,
  // This suite is the EIN-01B contract and runs against catalog v1 - the legacy-bound version,
  // which must stay valid and submittable after later versions exist. The current version
  // (bank evidence) is covered by submission-bank-evidence.test.ts.
  FORM_VERSION_2026_10_26_V1 as ONBOARDING_FORM_VERSION,
  type CatalogField,
} from "@/lib/onboarding/form-catalog";
import { catalogCanonicalText, catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { canonicalJson } from "@/lib/utils/canonical-json";
import { generateResumeToken, generateResumeTokenId, hashResumeToken } from "@/lib/applicants/tokens";
import { PRIVACY_NOTICE_VERSION } from "@/lib/config/onboarding-legal";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// EIN-01B: immutable submission snapshot, access-event evidence and the legacy /
// strict submission entry points (migrations 20261026090000 ... 20261026100000).
// All data is synthetic. The legacy tests deliberately call the five-argument RPC
// exactly like the already-deployed application does.

test.runIf(process.env.CI === "true" && !hasIsolatedTestEnvironment)(
  "EIN-01B database tests must not be skipped in CI: TEST_ENVIRONMENT is not 'true'",
  () => {
    throw new Error("CI did not provide the isolated test database (TEST_ENVIRONMENT !== 'true')");
  },
);

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const CATALOG_HASH = catalogSha256(FORM_CATALOG_2026_10_26_V1);
const ALL_FIELDS: CatalogField[] = FORM_CATALOG_2026_10_26_V1.sections.flatMap((section) => section.fields);

describe.skipIf(!hasIsolatedTestEnvironment)("submission snapshot (EIN-01B)", () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();
  const extraApplicantIds: string[] = [];
  const extraCandidateIds: string[] = [];
  const prefix = `ein-${randomUUID().slice(0, 8)}-`;
  let counter = 0;

  beforeAll(() => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
  });

  afterEach(async () => {
    // Inbound candidates reference their applicant, so they go first.
    if (extraCandidateIds.length > 0) {
      await pool.query("delete from public.zvoove_inbound_candidates where id = any($1::uuid[])", [extraCandidateIds]);
      extraCandidateIds.length = 0;
    }
    if (extraApplicantIds.length > 0) {
      await pool.query("delete from public.applicants where id = any($1::uuid[])", [extraApplicantIds]);
      extraApplicantIds.length = 0;
    }
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  // ------------------------------------------------------------------------------------------
  // Fixtures
  // ------------------------------------------------------------------------------------------
  const addMonthsIso = (iso: string, months: number): string => {
    const [y, m, d] = iso.split("-").map(Number);
    const date = new Date(Date.UTC(y, m - 1 + months, Math.min(d, 28)));
    return date.toISOString().slice(0, 10);
  };

  type Scenario = {
    nationality?: string;
    employment?: EmploymentV2Overrides;
    bank?: { taxId?: string | null; socialSecurityNumber?: string | null };
    addressAddition?: string | null;
    permits?: { residencePermitValidUntil: string | null; workPermitValidUntil: string | null };
    documents?: string[];
  };

  /** Builds a submittable in-progress applicant through the real RPCs. */
  async function applicant(scenario: Scenario = {}) {
    const created = await createSyntheticApplicant(client);
    tracker.track(created.applicantId);
    const id = created.applicantId;
    expectRpcSuccess(await saveValidPersonalData(client, id, { nationality: scenario.nationality ?? "Deutschland" }));
    expectRpcSuccess(await saveValidAddress(client, id, { addressAddition: scenario.addressAddition ?? null }));
    expectRpcSuccess(
      await saveValidEmploymentV2(client, id, { desiredStartDate: "2027-01-01", ...(scenario.employment ?? {}) }),
    );
    expectRpcSuccess(await saveValidBankDetails(client, id, scenario.bank ?? {}));
    expectRpcSuccess(await saveValidAdditionalInfo(client, id, scenario.permits ?? {}));
    expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: id }));
    for (const documentType of scenario.documents ?? []) {
      await uploadDocumentOfTypeForTest(client, id, documentType, tracker);
    }
    return created;
  }

  const DECLARATIONS = {
    p_information_correct: true,
    p_privacy_notice_acknowledged: true,
    p_document_authenticity_confirmed: false,
  };

  /** The five-argument call, exactly as the deployed application makes it. */
  const submitLegacy = (applicantId: string, overrides: Record<string, unknown> = {}) =>
    client.rpc("submit_applicant_onboarding", {
      p_applicant_id: applicantId,
      ...DECLARATIONS,
      p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
      ...overrides,
    });

  const submitV2 = (applicantId: string, resumeTokenId: string, overrides: Record<string, unknown> = {}) =>
    client.rpc("submit_applicant_onboarding_v2", {
      p_applicant_id: applicantId,
      ...DECLARATIONS,
      p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
      p_form_version: ONBOARDING_FORM_VERSION,
      p_catalog_sha256: CATALOG_HASH,
      p_session_resume_token_id: resumeTokenId,
      ...overrides,
    });

  async function loadSubmission(applicantId: string) {
    const { rows } = await pool.query(
      `select id, submitted_at, form_version, privacy_notice_version, evidence_level, snapshot_canonical,
              snapshot, snapshot_sha256
         from public.applicant_submissions where applicant_id = $1`,
      [applicantId],
    );
    return rows[0] as
      | {
          id: string;
          submitted_at: Date;
          form_version: string;
          privacy_notice_version: string;
          evidence_level: string;
          snapshot_canonical: string;
          snapshot: Json;
          snapshot_sha256: string;
        }
      | undefined;
  }

  const countSubmissions = async (applicantId: string) =>
    Number((await pool.query("select count(*) from public.applicant_submissions where applicant_id = $1", [applicantId])).rows[0].count);

  const snapshotFields = (snapshot: Json): Json[] => snapshot.sections.flatMap((section: Json) => section.fields);
  const fieldOf = (snapshot: Json, id: string): Json => {
    const matches = snapshotFields(snapshot).filter((field) => field.id === id);
    expect(matches, `field ${id}`).toHaveLength(1);
    return matches[0];
  };

  // ------------------------------------------------------------------------------------------
  // Catalog registry
  // ------------------------------------------------------------------------------------------
  describe("onboarding_form_versions", () => {
    test("the seeded row equals the TypeScript catalog byte for byte, and its hash is the canonical-JSON SHA-256", async () => {
      const { rows } = await pool.query(
        "select form_version, catalog_canonical, catalog, catalog_jcs_sha256, legacy_bound from public.onboarding_form_versions where form_version = $1",
        [ONBOARDING_FORM_VERSION],
      );
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.form_version).toBe(ONBOARDING_FORM_VERSION);
      expect(row.legacy_bound).toBe(true);
      expect(row.catalog_canonical).toBe(catalogCanonicalText(FORM_CATALOG_2026_10_26_V1));
      expect(row.catalog_jcs_sha256).toBe(CATALOG_HASH);
      expect(sha256Hex(row.catalog_canonical)).toBe(row.catalog_jcs_sha256);
      // The stored text really is canonical (recomputing it in Node from the parsed value changes nothing).
      expect(canonicalJson(JSON.parse(row.catalog_canonical))).toBe(row.catalog_canonical);
      expect(row.catalog).toEqual(JSON.parse(row.catalog_canonical));
    });

    test("only one version can be bound to legacy callers", async () => {
      await expect(
        pool.query(
          `insert into public.onboarding_form_versions (form_version, catalog_canonical, catalog, catalog_jcs_sha256, legacy_bound)
           values ('2099-01-01-v1', '{}', '{}', $1, true)`,
          [sha256Hex("{}")],
        ),
      ).rejects.toThrow(/one_legacy_bound|duplicate key/);
    });

    test("the CHECK constraints reject a wrong hash and a text/jsonb mismatch", async () => {
      await expect(
        pool.query(
          `insert into public.onboarding_form_versions (form_version, catalog_canonical, catalog, catalog_jcs_sha256)
           values ('2099-01-02-v1', '{}', '{}', $1)`,
          ["0".repeat(64)],
        ),
      ).rejects.toThrow(/hash_matches/);
      await expect(
        pool.query(
          `insert into public.onboarding_form_versions (form_version, catalog_canonical, catalog, catalog_jcs_sha256)
           values ('2099-01-03-v1', '{}', '{"a":1}', $1)`,
          [sha256Hex("{}")],
        ),
      ).rejects.toThrow(/catalog_matches/);
    });

    test("a registered version can never be updated, deleted or truncated", async () => {
      await expect(pool.query("update public.onboarding_form_versions set legacy_bound = false")).rejects.toThrow(/immutable/);
      await expect(pool.query("delete from public.onboarding_form_versions")).rejects.toThrow(/immutable/);
      await expect(pool.query("truncate public.onboarding_form_versions cascade")).rejects.toThrow(/immutable/);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Legacy five-argument compatibility (the deployed application)
  // ------------------------------------------------------------------------------------------
  describe("legacy five-argument entry point (deployed application)", () => {
    test("EU applicant without documents: submission succeeds and an honestly labelled snapshot is written", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitLegacy(a.applicantId));

      const { data } = await client.from("applicants").select("status").eq("id", a.applicantId).single();
      expect(data?.status).toBe("submitted");

      const row = (await loadSubmission(a.applicantId))!;
      expect(row.evidence_level).toBe("legacy_unconfirmed");
      expect(row.form_version).toBe(ONBOARDING_FORM_VERSION);
      expect(row.snapshot.capture.evidence_level).toBe("legacy_unconfirmed");
      expect(row.snapshot.capture.catalog_confirmed_by_caller).toBe(false);
      // Session evidence cannot be claimed for a caller that does not name its session.
      expect(row.snapshot.access.submission_session).toEqual({ status: "not_recorded" });
      expect(row.snapshot.network).toEqual({ status: "not_collected", reason: "policy_pending" });
      expect(row.snapshot.privacy_notice.consistent_with_catalog).toBe(true);
      expect(row.snapshot.privacy_notice.document_sha256).toBe(
        FORM_CATALOG_2026_10_26_V1.privacy_notice.document_sha256,
      );
    });

    test("an unexpected privacy version (as sent by the existing test suite) is recorded as inconsistent, not refused, and not asserted to match", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitLegacy(a.applicantId, { p_privacy_notice_version: "test-v1" }));
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.privacy_notice_version).toBe("test-v1");
      expect(row.snapshot.privacy_notice).toMatchObject({
        version: "test-v1",
        catalog_version: PRIVACY_NOTICE_VERSION,
        consistent_with_catalog: false,
        document_path: null,
        document_sha256: null,
      });
      const { data } = await client.from("applicant_profiles").select("privacy_notice_version").eq("applicant_id", a.applicantId).single();
      expect(data?.privacy_notice_version).toBe("test-v1");
    });

    test("non-EU applicant with permits, documents present, all three declarations", async () => {
      const today = berlinTodayForTest().iso;
      const a = await applicant({
        nationality: "Kamerun",
        permits: { residencePermitValidUntil: addMonthsIso(today, 12), workPermitValidUntil: addMonthsIso(today, 6) },
        documents: ["residence_permit"],
      });
      expectRpcSuccess(await submitLegacy(a.applicantId, { p_document_authenticity_confirmed: true }));
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.snapshot.declarations.map((d: Json) => [d.id, d.status, d.answer])).toEqual([
        ["declaration.information_correct", "confirmed", true],
        ["declaration.document_authenticity", "confirmed", true],
        ["declaration.privacy_notice", "confirmed", true],
      ]);
      expect(fieldOf(row.snapshot, "additional.is_eu_citizen")).toMatchObject({ status: "derived", value: false });
      expect(fieldOf(row.snapshot, "additional.residence_permit_valid_until")).toMatchObject({
        status: "answered",
        value: addMonthsIso(today, 12),
      });
      expect(row.snapshot.documents.as_of_submission.map((d: Json) => d.document_type)).toEqual(["residence_permit"]);
    });

    test("required declarations missing or documents without authenticity confirmation: the existing refusals are unchanged and write no snapshot", async () => {
      const a = await applicant({ nationality: "Kamerun", documents: ["residence_permit"] });
      expectRpcError(await submitLegacy(a.applicantId, { p_information_correct: false }), "P0004");
      expectRpcError(await submitLegacy(a.applicantId, { p_privacy_notice_acknowledged: false }), "P0004");
      expectRpcError(await submitLegacy(a.applicantId, { p_document_authenticity_confirmed: false }), "P0004");
      expectRpcError(await submitLegacy(a.applicantId, { p_privacy_notice_version: "  " }), "P0004");
      expect(await countSubmissions(a.applicantId)).toBe(0);
      const { data } = await client.from("applicants").select("status").eq("id", a.applicantId).single();
      expect(data?.status).toBe("in_progress");
    });

    test("an incomplete applicant is refused exactly as before and writes nothing", async () => {
      const created = await createSyntheticApplicant(client);
      tracker.track(created.applicantId);
      expectRpcError(await submitLegacy(created.applicantId), "P0004");
      expect(await countSubmissions(created.applicantId)).toBe(0);
    });

    test("an unknown applicant and a completed applicant keep their existing error codes", async () => {
      expectRpcError(await submitLegacy(randomUUID()), "P0002");
      const a = await applicant();
      await setApplicantStatusForTest(pool, a.applicantId, "completed");
      expectRpcError(await submitLegacy(a.applicantId), "P0003");
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Strict v2 entry point
  // ------------------------------------------------------------------------------------------
  describe("strict v2 entry point", () => {
    test("confirmed evidence: catalog hash and submitting session are bound into the snapshot", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const row = (await loadSubmission(a.applicantId))!;
      expect(row.evidence_level).toBe("confirmed");
      expect(row.snapshot.form_version).toBe(ONBOARDING_FORM_VERSION);
      expect(row.snapshot.catalog_sha256).toBe(CATALOG_HASH);
      expect(row.snapshot.capture).toMatchObject({ evidence_level: "confirmed", catalog_confirmed_by_caller: true });
      expect(row.snapshot.access.submission_session).toMatchObject({
        status: "recorded",
        method: "self_start",
        basis: "inferred_shape",
        linked_to_submission_by: "resume_token_match",
      });
    });

    test("refused without evidence, with the wrong catalog hash, an unknown version, another privacy version or a stale session — and nothing is written", async () => {
      const a = await applicant();
      const cases: [Record<string, unknown>, string][] = [
        [{ p_form_version: null }, "evidence_required"],
        [{ p_catalog_sha256: null }, "evidence_required"],
        [{ p_session_resume_token_id: null }, "evidence_required"],
        [{ p_catalog_sha256: "0".repeat(64) }, "catalog_mismatch"],
        [{ p_form_version: "2099-01-01-v1" }, "catalog_mismatch"],
        [{ p_privacy_notice_version: "2020-01-01-v9" }, "privacy_version_mismatch"],
        [{ p_session_resume_token_id: randomUUID() }, "session_changed"],
      ];
      for (const [overrides, hint] of cases) {
        const result = await submitV2(a.applicantId, a.resumeTokenId, overrides);
        expect(result.error, hint).not.toBeNull();
        expect(result.error?.hint, hint).toBe(hint);
      }
      expect(await countSubmissions(a.applicantId)).toBe(0);
      const { rows } = await pool.query(
        `select a.status, a.submitted_at, p.information_correct, p.privacy_notice_acknowledged, p.declarations_confirmed_at,
                p.privacy_notice_version
           from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id where a.id = $1`,
        [a.applicantId],
      );
      expect(rows[0]).toMatchObject({
        status: "in_progress",
        submitted_at: null,
        information_correct: false,
        privacy_notice_acknowledged: false,
        declarations_confirmed_at: null,
        privacy_notice_version: null,
      });
    });
  });

  // ------------------------------------------------------------------------------------------
  // Atomicity, idempotency, timestamps
  // ------------------------------------------------------------------------------------------
  describe("atomicity and idempotency", () => {
    test("one transaction: submitted_at, declarations_confirmed_at, last_activity_at and the snapshot share one timestamp", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const { rows } = await pool.query(
        `select a.submitted_at, a.last_activity_at, p.declarations_confirmed_at, s.submitted_at as snapshot_at
           from public.applicants a
           join public.applicant_profiles p on p.applicant_id = a.id
           join public.applicant_submissions s on s.applicant_id = a.id
          where a.id = $1`,
        [a.applicantId],
      );
      const row = rows[0];
      expect(row.submitted_at.getTime()).toBe(row.declarations_confirmed_at.getTime());
      expect(row.submitted_at.getTime()).toBe(row.last_activity_at.getTime());
      expect(row.submitted_at.getTime()).toBe(row.snapshot_at.getTime());
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      // JavaScript dates have millisecond precision; compare the microsecond text rendered by the database.
      const { rows: formatted } = await pool.query(
        `select to_char(submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t from public.applicants where id = $1`,
        [a.applicantId],
      );
      expect(snapshot.submitted_at).toBe(formatted[0].t);
      for (const declaration of snapshot.declarations.filter((d: Json) => d.presented)) {
        expect(declaration.confirmed_at).toBe(snapshot.submitted_at);
      }
    });

    test("a failing snapshot insert rolls the whole submission back (status, declarations, workflow)", async () => {
      const a = await applicant();
      // A pre-existing row for the same applicant makes the snapshot insert fail on the unique key.
      await pool.query(
        `insert into public.applicant_submissions
           (applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version, evidence_level,
            snapshot_canonical, snapshot, snapshot_sha256)
         values ($1, now(), 'submission-snapshot/1', $2, 'x', 'confirmed', '{}', '{}', $3)`,
        [a.applicantId, ONBOARDING_FORM_VERSION, sha256Hex("{}")],
      );
      const result = await submitV2(a.applicantId, a.resumeTokenId);
      expect(result.error).not.toBeNull();
      const { rows } = await pool.query(
        `select a.status, a.submitted_at, p.information_correct, p.declarations_confirmed_at,
                (select count(*) from public.applicant_office_workflow w where w.applicant_id = a.id) as workflows
           from public.applicants a join public.applicant_profiles p on p.applicant_id = a.id where a.id = $1`,
        [a.applicantId],
      );
      expect(rows[0]).toMatchObject({ status: "in_progress", submitted_at: null, information_correct: false, declarations_confirmed_at: null });
      expect(Number(rows[0].workflows)).toBe(0);
    });

    test("a replay changes nothing: same row, same hash, same submitted_at", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const first = (await loadSubmission(a.applicantId))!;
      const firstSubmittedAt = (await pool.query("select submitted_at from public.applicants where id = $1", [a.applicantId])).rows[0].submitted_at;

      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      expectRpcSuccess(await submitLegacy(a.applicantId));
      expect(await countSubmissions(a.applicantId)).toBe(1);
      const second = (await loadSubmission(a.applicantId))!;
      expect(second.id).toBe(first.id);
      expect(second.snapshot_sha256).toBe(first.snapshot_sha256);
      expect(second.evidence_level).toBe("confirmed");
      const secondSubmittedAt = (await pool.query("select submitted_at from public.applicants where id = $1", [a.applicantId])).rows[0].submitted_at;
      expect(secondSubmittedAt.getTime()).toBe(firstSubmittedAt.getTime());
    });

    test("two concurrent submissions produce exactly one snapshot and both calls succeed", async () => {
      const a = await applicant();
      const [one, two] = await Promise.all([submitV2(a.applicantId, a.resumeTokenId), submitLegacy(a.applicantId)]);
      expect(one.error).toBeNull();
      expect(two.error).toBeNull();
      expect(await countSubmissions(a.applicantId)).toBe(1);
    });

    test("a historical submitted applicant (no snapshot) never receives one retroactively", async () => {
      const a = await applicant();
      // Simulate a pre-EIN-01B submission: submitted without the snapshot step.
      await pool.query(
        "update public.applicants set status = 'submitted', submitted_at = now() - interval '30 days' where id = $1",
        [a.applicantId],
      );
      expectRpcSuccess(await submitLegacy(a.applicantId));
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Immutability, canonical serialization, privileges, erasure
  // ------------------------------------------------------------------------------------------
  describe("immutability, canonical hash and privileges", () => {
    test("the stored hash is SHA-256 over the stored canonical text, which is the jsonb's text form", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const row = (await loadSubmission(a.applicantId))!;
      expect(sha256Hex(row.snapshot_canonical)).toBe(row.snapshot_sha256);
      expect(JSON.parse(row.snapshot_canonical)).toEqual(row.snapshot);
      const sameText = (await pool.query("select snapshot::text as t from public.applicant_submissions where id = $1", [row.id])).rows[0].t;
      expect(sameText).toBe(row.snapshot_canonical);
    });

    test("golden vector: PostgreSQL's text form of a fixed jsonb is stable (guards against a serialization change after an upgrade)", async () => {
      const { rows } = await pool.query(
        `select ('{"b": [1, 2], "aa": {"z": null, "y": true}, "a": "Größe – ü"}'::jsonb)::text as t`,
      );
      expect(rows[0].t).toBe('{"a": "Größe – ü", "b": [1, 2], "aa": {"y": true, "z": null}}');
    });

    test("UPDATE, DELETE and TRUNCATE are refused, even for the table owner", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      await expect(pool.query("update public.applicant_submissions set evidence_level = 'confirmed' where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
      await expect(pool.query("update public.applicant_submissions set snapshot_canonical = '{}' where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
      await expect(pool.query("delete from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
      // Refused by the immutability trigger; since EIN-02 also by the foreign key from
      // submission_receipts (PostgreSQL refuses to truncate a referenced table before any trigger runs).
      await expect(pool.query("truncate public.applicant_submissions")).rejects.toThrow(/immutable|cannot truncate a table referenced/);
      await expect(pool.query("truncate public.applicant_submissions cascade")).rejects.toThrow(/immutable/);
      await expect(pool.query("update public.applicant_access_events set access_method = 'unknown' where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
      await expect(pool.query("delete from public.applicant_access_events where applicant_id = $1", [a.applicantId])).rejects.toThrow(/immutable/);
      await expect(pool.query("truncate public.applicant_access_events")).rejects.toThrow(/immutable/);
      expect(await countSubmissions(a.applicantId)).toBe(1);
    });

    test("deleting the whole applicant is the only way the evidence disappears (guarded cascade)", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      expect(await countSubmissions(a.applicantId)).toBe(1);
      await pool.query("delete from public.applicants where id = $1", [a.applicantId]);
      expect(await countSubmissions(a.applicantId)).toBe(0);
      const events = await pool.query("select count(*) from public.applicant_access_events where applicant_id = $1", [a.applicantId]);
      expect(Number(events.rows[0].count)).toBe(0);
    });

    test("the exact foreign keys: applicants -> events/submissions cascade, submissions -> registry restrict", async () => {
      const { rows } = await pool.query(
        `select conrelid::regclass::text as tbl, pg_get_constraintdef(oid) as def
           from pg_constraint
          where contype = 'f' and conrelid in ('public.applicant_access_events'::regclass, 'public.applicant_submissions'::regclass)
          order by 1, 2`,
      );
      expect(rows.map((row) => `${row.tbl}: ${row.def}`)).toEqual([
        "applicant_access_events: FOREIGN KEY (applicant_id) REFERENCES applicants(id) ON DELETE CASCADE",
        "applicant_submissions: FOREIGN KEY (applicant_id) REFERENCES applicants(id) ON DELETE CASCADE",
        "applicant_submissions: FOREIGN KEY (form_version) REFERENCES onboarding_form_versions(form_version) ON DELETE RESTRICT",
      ]);
    });

    test("service_role cannot read the snapshot or token columns, cannot write, and has no access to the internal function", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));

      expectPermissionDenied(await client.from("applicant_submissions").select("snapshot").eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("applicant_submissions").select("snapshot_canonical").eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("applicant_access_events").select("resume_token_id, recovery_token_id").eq("applicant_id", a.applicantId));
      const metadata = await client.from("applicant_submissions").select("id, snapshot_sha256, evidence_level").eq("applicant_id", a.applicantId);
      expect(metadata.error).toBeNull();
      expect(metadata.data).toHaveLength(1);

      expectPermissionDenied(await client.from("applicant_submissions").update({ evidence_level: "confirmed" }).eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("applicant_submissions").delete().eq("applicant_id", a.applicantId));
      expectPermissionDenied(await client.from("onboarding_form_versions").select("catalog_canonical"));

      expectPermissionDenied(
        await client.rpc("internal_submit_applicant_onboarding", {
          p_applicant_id: a.applicantId,
          ...DECLARATIONS,
          p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
          p_form_version: null,
          p_catalog_sha256: null,
          p_session_resume_token_id: null,
          p_evidence_level: "legacy_unconfirmed",
        }),
      );
      expectPermissionDenied(
        await client.rpc("internal_build_submission_snapshot", {
          p_applicant_id: a.applicantId,
          p_form_version: ONBOARDING_FORM_VERSION,
          p_submitted_at: new Date().toISOString(),
          p_information_correct: true,
          p_privacy_acknowledged: true,
          p_authenticity_confirmed: false,
          p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
          p_session_resume_token_id: null,
          p_evidence_level: "confirmed",
        }),
      );
    });

    test("the receipt read RPC returns the canonical text and hash to service_role only", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const rows = expectRpcSuccess(await client.rpc("get_applicant_submission_for_receipt", { p_applicant_id: a.applicantId })) as Json[];
      expect(rows).toHaveLength(1);
      expect(sha256Hex(rows[0].snapshot_canonical)).toBe(rows[0].snapshot_sha256);
      expect(rows[0].evidence_level).toBe("confirmed");

      expectPermissionDenied(await anon.rpc("get_applicant_submission_for_receipt", { p_applicant_id: a.applicantId }));
      expectPermissionDenied(await anon.rpc("submit_applicant_onboarding_v2", {
        p_applicant_id: a.applicantId,
        ...DECLARATIONS,
        p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
        p_form_version: ONBOARDING_FORM_VERSION,
        p_catalog_sha256: CATALOG_HASH,
        p_session_resume_token_id: a.resumeTokenId,
      }));
      expectPermissionDenied(await anon.rpc("submit_applicant_onboarding", {
        p_applicant_id: a.applicantId,
        ...DECLARATIONS,
        p_privacy_notice_version: PRIVACY_NOTICE_VERSION,
      }));
      expectPermissionDenied(await anon.from("applicant_submissions").select("id"));
      expectPermissionDenied(await anon.from("applicant_access_events").select("id"));
      expectPermissionDenied(await anon.from("onboarding_form_versions").select("form_version"));
    });

    test("row level security is enabled on all three evidence tables", async () => {
      const { rows } = await pool.query(
        `select relname, relrowsecurity from pg_class
          where relnamespace = 'public'::regnamespace
            and relname in ('onboarding_form_versions', 'applicant_access_events', 'applicant_submissions')
          order by relname`,
      );
      expect(rows).toEqual([
        { relname: "applicant_access_events", relrowsecurity: true },
        { relname: "applicant_submissions", relrowsecurity: true },
        { relname: "onboarding_form_versions", relrowsecurity: true },
      ]);
    });

    test("the snapshot contains no secret: no resume token, hash or recovery token", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const text = (await loadSubmission(a.applicantId))!.snapshot_canonical;
      expect(text).not.toContain(a.resumeToken);
      expect(text).not.toContain(hashResumeToken(a.resumeToken));
      expect(text).not.toContain(a.resumeTokenId);
      // ("resume_token_match" is the documented label of how the session was linked, not a token.)
      expect(text.replace("resume_token_match", "")).not.toMatch(/token_hash|resume_token|recovery_token|cookie|password/i);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Completeness: every presented question, applicability, optional / required / stale values
  // ------------------------------------------------------------------------------------------
  describe("completeness and conditional applicability", () => {
    type Facts = {
      eu: boolean;
      status: string;
      hasSecondary: boolean;
      secondaryType: string | null;
      hadAgency: boolean;
      hadShortTerm: boolean;
    };

    /** Independent statement of which questions the applicant forms show — written from the forms, not from the catalog rules. */
    function expectedApplicableIds(f: Facts): Set<string> {
      const ids = new Set(
        ALL_FIELDS.map((field) => field.id).filter((id) =>
          [
            "registration.email", "registration.phone",
            "personal.salutation", "personal.first_name", "personal.last_name", "personal.date_of_birth",
            "personal.place_of_birth", "personal.country_of_birth", "personal.nationality", "personal.gender",
            "personal.marital_status", "personal.branch",
            "address.street", "address.house_number", "address.addition", "address.postal_code", "address.city",
            "address.country", "address.contact_phone",
            "employment.current_status", "employment.desired_start_date", "employment.has_secondary",
            "employment.had_agency", "employment.had_short_term",
            "bank.account_holder", "bank.iban", "bank.tax_id", "bank.social_security_number",
            "additional.insurance_type", "additional.insurance_status", "additional.provider_name",
            "additional.is_eu_citizen",
          ].includes(id),
        ),
      );
      if (f.status === "other") ids.add("employment.other_status");
      if (f.status === "employed" || f.status === "working_student") ids.add("employment.current_employer");
      if (f.status === "employed") ids.add("employment.current_employment_type");
      if (f.status === "apprentice") ids.add("employment.apprenticeship_company");
      if (f.hasSecondary) {
        ids.add("employment.secondary_type");
        if (f.secondaryType === "other") ids.add("employment.secondary_other");
        if (f.secondaryType !== null) ids.add("employment.secondary_employer");
      }
      if (f.hadAgency) for (const id of ["name", "from", "to", "client"]) ids.add(`employment.agency_${id}`);
      if (f.hadShortTerm) ids.add("employment.short_term_days");
      if (!f.eu) {
        ids.add("additional.residence_permit_valid_until");
        ids.add("additional.work_permit_valid_until");
      }
      return ids;
    }

    const today = berlinTodayForTest().iso;
    const agency = {
      hadTempAgencyEmployment18m: true,
      priorAgencyEmployerName: "Zeitarbeit AG",
      priorAgencyFrom: addMonthsIso(today, -8),
      priorAgencyTo: addMonthsIso(today, -2),
      priorAgencyClientName: "Kunde GmbH",
    };

    const scenarios: { name: string; facts: Facts; scenario: Scenario }[] = [
      {
        name: "EU, Hauptbeschäftigung, nothing conditional",
        facts: { eu: true, status: "employed", hasSecondary: false, secondaryType: null, hadAgency: false, hadShortTerm: false },
        scenario: {},
      },
      {
        name: "EU, Werkstudent with a minijob secondary employment",
        facts: { eu: true, status: "working_student", hasSecondary: true, secondaryType: "mini_job", hadAgency: false, hadShortTerm: false },
        scenario: {
          employment: { currentStatus: "working_student", currentEmploymentType: null, hasSecondaryEmployment: true, secondaryEmploymentType: "mini_job" },
        },
      },
      {
        name: "EU, Sonstiges with every conditional answered yes (other secondary, agency, short-term)",
        facts: { eu: true, status: "other", hasSecondary: true, secondaryType: "other", hadAgency: true, hadShortTerm: true },
        scenario: {
          employment: {
            currentStatus: "other",
            otherCurrentStatus: "Elternzeit",
            currentEmployerName: null,
            currentEmploymentType: null,
            hasSecondaryEmployment: true,
            secondaryEmploymentType: "other",
            secondaryEmploymentOther: "Vereinsarbeit",
            ...agency,
            hadShortTermEmploymentThisYear: true,
            shortTermEmploymentDays: 12,
          },
        },
      },
      {
        name: "non-EU, Auszubildende with permits, tax id and social security number",
        facts: { eu: false, status: "apprentice", hasSecondary: false, secondaryType: null, hadAgency: false, hadShortTerm: false },
        scenario: {
          nationality: "Kamerun",
          employment: { currentStatus: "apprentice", apprenticeshipCompanyName: "Ausbildung GmbH", currentEmployerName: null, currentEmploymentType: null },
          bank: { taxId: "12345678995", socialSecurityNumber: "12345678A123" },
          permits: { residencePermitValidUntil: addMonthsIso(today, 10), workPermitValidUntil: null },
        },
      },
      {
        name: "EU, Schüler/in with a certificate",
        facts: { eu: true, status: "school_student", hasSecondary: false, secondaryType: null, hadAgency: false, hadShortTerm: false },
        scenario: {
          employment: { currentStatus: "school_student", currentEmployerName: null, currentEmploymentType: null },
          documents: ["school_certificate"],
        },
      },
      {
        name: "EU, arbeitssuchend with a short-term secondary employment",
        facts: { eu: true, status: "job_seeking", hasSecondary: true, secondaryType: "short_term", hadAgency: false, hadShortTerm: false },
        scenario: {
          employment: {
            currentStatus: "job_seeking",
            currentEmployerName: null,
            currentEmploymentType: null,
            hasSecondaryEmployment: true,
            secondaryEmploymentType: "short_term",
          },
        },
      },
    ];

    test.each(scenarios)("$name: exactly the presented questions apply, in catalog order, with the stored answers", async ({ facts, scenario }) => {
      const a = await applicant(scenario);
      expectRpcSuccess(
        await submitV2(a.applicantId, a.resumeTokenId, {
          p_document_authenticity_confirmed: (scenario.documents ?? []).length > 0,
        }),
      );
      const row = (await loadSubmission(a.applicantId))!;
      const snapshot = row.snapshot;

      // Every catalog field appears exactly once, in catalog order; sections in catalog order.
      expect(snapshotFields(snapshot).map((field) => field.id)).toEqual(ALL_FIELDS.map((field) => field.id));
      expect(snapshot.sections.map((section: Json) => section.id)).toEqual(
        FORM_CATALOG_2026_10_26_V1.sections.map((section) => section.id),
      );
      expect(snapshot.capture.fields_total).toBe(ALL_FIELDS.length);

      const applicable = snapshotFields(snapshot).filter((field) => field.status !== "not_applicable").map((field) => field.id);
      const expected = expectedApplicableIds(facts);
      expect(new Set(applicable)).toEqual(expected);
      expect(snapshot.capture.fields_applicable).toBe(expected.size);

      // Stored answers are reproduced exactly; unanswered optional ones are explicit; inapplicable ones carry no value.
      const profile = (await pool.query("select to_jsonb(p) as p from public.applicant_profiles p where applicant_id = $1", [a.applicantId])).rows[0].p;
      const applicantRow = (await pool.query("select email, phone from public.applicants where id = $1", [a.applicantId])).rows[0];
      for (const field of ALL_FIELDS) {
        const out = fieldOf(snapshot, field.id);
        const stored = field.source.table === "applicant" ? applicantRow[field.source.column] : profile[field.source.column];
        if (out.status === "not_applicable") {
          expect(out).not.toHaveProperty("value");
          expect(out).not.toHaveProperty("value_label");
        } else if (out.status === "answered" || out.status === "derived") {
          expect(out.value, field.id).toEqual(stored);
          if (field.type === "enum") {
            const known = [...(field.options ?? []), ...(field.legacy_options ?? [])].find((o) => o.value === stored);
            expect(out.value_label, field.id).toBe(known?.label ?? null);
          }
        } else {
          expect(out.status).toBe("not_answered");
          expect(stored === null || stored === "").toBe(true);
          expect(field.required === true && field.kind !== "derived", `${field.id} is required but unanswered`).toBe(false);
        }
      }
      // Required applicable questions are always answered.
      for (const field of ALL_FIELDS.filter((f) => f.required)) {
        const out = fieldOf(snapshot, field.id);
        if (out.status !== "not_applicable") expect(out.status, field.id).toBe("answered");
      }
    });

    test("optional questions: unanswered is explicit, answered keeps the sensitivity flag", async () => {
      const empty = await applicant();
      expectRpcSuccess(await submitV2(empty.applicantId, empty.resumeTokenId));
      const e = (await loadSubmission(empty.applicantId))!.snapshot;
      for (const id of ["address.addition", "bank.tax_id", "bank.social_security_number"]) {
        expect(fieldOf(e, id).status, id).toBe("not_answered");
      }
      expect(fieldOf(e, "bank.tax_id").sensitivity).toBe("identifier");
      expect(fieldOf(e, "bank.social_security_number").hint).toContain("Optional");

      const filled = await applicant({ addressAddition: "Hinterhaus", bank: { taxId: "12345678995", socialSecurityNumber: "12345678A123" } });
      expectRpcSuccess(await submitV2(filled.applicantId, filled.resumeTokenId));
      const f = (await loadSubmission(filled.applicantId))!.snapshot;
      expect(fieldOf(f, "address.addition")).toMatchObject({ status: "answered", value: "Hinterhaus" });
      expect(fieldOf(f, "bank.iban")).toMatchObject({ status: "answered", sensitivity: "financial" });
      expect(fieldOf(f, "bank.tax_id")).toMatchObject({ status: "answered", sensitivity: "identifier" });
      // The full value is recorded (the PDF decides about masking later).
      expect(fieldOf(f, "bank.iban").value).toBe("DE89370400440532013000");
    });

    test("a stale stored answer of a question that is not shown is never carried into the snapshot", async () => {
      const a = await applicant({ employment: { currentStatus: "job_seeking", currentEmployerName: null, currentEmploymentType: null } });
      // Values the database itself still allows to linger after an applicant changed an earlier answer.
      await pool.query(
        `update public.applicant_profiles
            set current_employer_name = 'Veraltete Firma GmbH', current_employment_type = 'part_time',
                apprenticeship_company_name = 'Alter Betrieb', other_current_status = 'Altes Sonstiges'
          where applicant_id = $1`,
        [a.applicantId],
      );
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const row = (await loadSubmission(a.applicantId))!;
      for (const id of [
        "employment.current_employer",
        "employment.current_employment_type",
        "employment.apprenticeship_company",
        "employment.other_status",
      ]) {
        expect(fieldOf(row.snapshot, id).status, id).toBe("not_applicable");
      }
      expect(row.snapshot_canonical).not.toMatch(/Veraltete Firma|Alter Betrieb|Altes Sonstiges/);
      expect(row.snapshot_canonical).not.toContain("part_time");
    });

    test("a retired stored option value keeps its label and is marked as no longer offered", async () => {
      const a = await applicant();
      await pool.query("update public.applicant_profiles set marital_status = 'Geschieden' where applicant_id = $1", [a.applicantId]);
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(fieldOf(snapshot, "personal.marital_status")).toMatchObject({ value: "Geschieden", value_label: "Geschieden", value_offered: false });
      expect(fieldOf(snapshot, "personal.gender").value_offered).toBe(true);
    });

    test("headings, helper texts and the submission-time context are recorded with their placeholders resolved", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      const { year } = berlinTodayForTest();
      expect(snapshot.context.year).toBe(year);
      expect(snapshot.context.berlin_date).toBe(berlinTodayForTest().iso);
      const employment = snapshot.sections.find((s: Json) => s.id === "employment");
      expect(employment.intro).toContain("Ihre aktuelle Haupttätigkeit");
      const groups = Object.fromEntries(employment.groups.map((g: Json) => [g.id, g]));
      expect(groups.short_term.heading).toBe(`Kurzfristige Beschäftigung im Jahr ${year}`);
      expect(groups.prior_agency.help).toBe(`Maßgeblich ist der Zeitraum der letzten 18 Monate, also seit dem ${snapshot.context.prior_agency_window_start}.`);
      expect(snapshot.context.prior_agency_window_start).toMatch(/^\d{2}\.\d{2}\.\d{4}$/);
      expect(fieldOf(snapshot, "employment.had_short_term").label).toBe(`Waren Sie im Jahr ${year} bereits kurzfristig beschäftigt?`);
      expect(fieldOf(snapshot, "employment.had_short_term").group).toBe("short_term");
      expect(JSON.stringify(snapshot)).not.toMatch(/\{year\}|\{window_start\}/);
    });

    test("the questionnaire excludes the legacy employment columns", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const text = (await loadSubmission(a.applicantId))!.snapshot_canonical;
      expect(text).not.toMatch(/preferred_employment_type|weekly_hours|employment_priority/);
    });
  });

  // ------------------------------------------------------------------------------------------
  // Confirmations and documents
  // ------------------------------------------------------------------------------------------
  describe("confirmations and documents", () => {
    test("without documents: two confirmations given, the authenticity statement was not presented (answer null, never false)", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      const byId = Object.fromEntries(snapshot.declarations.map((d: Json) => [d.id, d]));
      expect(Object.keys(byId)).toEqual(["declaration.information_correct", "declaration.document_authenticity", "declaration.privacy_notice"]);
      expect(byId["declaration.document_authenticity"]).toMatchObject({ presented: false, status: "not_presented", answer: null, confirmed_at: null });
      expect(byId["declaration.information_correct"]).toMatchObject({ presented: true, status: "confirmed", answer: true });
      expect(byId["declaration.privacy_notice"]).toMatchObject({ presented: true, status: "confirmed", answer: true, group_heading: "Datenschutz" });
      expect(snapshot.documents.as_of_submission).toEqual([]);
      const { data } = await client.from("applicant_profiles").select("document_authenticity_confirmed").eq("applicant_id", a.applicantId).single();
      expect(data?.document_authenticity_confirmed).toBe(false);
    });

    test("with a document: all three confirmations are recorded with the catalog's full wording", async () => {
      const a = await applicant({ nationality: "Kamerun", documents: ["residence_permit"] });
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId, { p_document_authenticity_confirmed: true }));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      expect(snapshot.declarations).toHaveLength(3);
      for (const [index, declaration] of FORM_CATALOG_2026_10_26_V1.declarations.entries()) {
        const recorded = snapshot.declarations[index];
        expect(recorded.id).toBe(declaration.id);
        expect(recorded.wording_plain).toBe(declaration.wording_plain);
        expect(recorded.wording_segments).toEqual(declaration.wording_segments);
        expect(recorded).toMatchObject({ presented: true, status: "confirmed", answer: true });
      }
      const { data } = await client.from("applicant_profiles").select("document_authenticity_confirmed").eq("applicant_id", a.applicantId).single();
      expect(data?.document_authenticity_confirmed).toBe(true);
    });

    test("documents as of submission: only uploaded/verified/rejected files, with metadata; open requirements are listed", async () => {
      const a = await applicant({ nationality: "Kamerun", documents: ["residence_permit"] });
      // A second requirement whose upload was prepared but never confirmed must not count as submitted.
      const { data: requirement } = await client.from("applicant_document_requirements").select("id").eq("applicant_id", a.applicantId).eq("document_type", "work_permit").single();
      const prep = expectRpcSuccess(
        await client.rpc("prepare_document_upload", {
          p_applicant_id: a.applicantId,
          p_requirement_id: requirement!.id,
          p_original_filename: "pending.png",
          p_mime_type: "image/png",
          p_file_size: 100,
          p_replaced_document_id: null,
        }),
      );
      expect(prep).toBeTruthy();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId, { p_document_authenticity_confirmed: true }));
      const snapshot = (await loadSubmission(a.applicantId))!.snapshot;
      const documents = snapshot.documents.as_of_submission;
      expect(documents).toHaveLength(1);
      expect(documents[0]).toMatchObject({ document_type: "residence_permit", label: "Aufenthaltstitel", status: "uploaded", mime_type: "image/png" });
      expect(documents[0].uploaded_at).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
      expect(documents[0]).toHaveProperty("side"); // JSON null before PR #102's column exists, the value after
      expect(snapshot.documents.outstanding.map((d: Json) => d.document_type)).toContain("work_permit");
      expect(snapshot.documents.outstanding.map((d: Json) => d.document_type)).not.toContain("residence_permit");
    });

    test("when applicant_documents.side exists (PR #102) the snapshot records it; before that it is JSON null", async () => {
      const hasSide =
        (
          await pool.query(
            "select 1 from information_schema.columns where table_schema = 'public' and table_name = 'applicant_documents' and column_name = 'side'",
          )
        ).rowCount === 1;
      const a = await applicant({ nationality: "Kamerun", documents: ["residence_permit"] });
      if (hasSide) {
        await pool.query("update public.applicant_documents set side = 'front' where applicant_id = $1", [a.applicantId]);
      }
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId, { p_document_authenticity_confirmed: true }));
      const documents = (await loadSubmission(a.applicantId))!.snapshot.documents.as_of_submission;
      expect(documents).toHaveLength(1);
      expect(documents[0].side).toBe(hasSide ? "front" : null);
    });

    test("office edits after submission leave the snapshot untouched", async () => {
      const a = await applicant();
      expectRpcSuccess(await submitV2(a.applicantId, a.resumeTokenId));
      const before = (await loadSubmission(a.applicantId))!;
      await pool.query("update public.applicant_profiles set first_name = 'Geändert', iban = 'DE02120300000000202051' where applicant_id = $1", [a.applicantId]);
      const after = (await loadSubmission(a.applicantId))!;
      expect(after.snapshot_sha256).toBe(before.snapshot_sha256);
      expect(after.snapshot_canonical).toBe(before.snapshot_canonical);
      expect(fieldOf(after.snapshot, "personal.first_name").value).not.toBe("Geändert");
    });
  });

  // ------------------------------------------------------------------------------------------
  // Access events
  // ------------------------------------------------------------------------------------------
  describe("applicant access events", () => {
    const events = async (applicantId: string) =>
      (
        await pool.query(
          "select seq, event_type, access_method, basis, resume_token_id, recovery_token_id, occurred_at from public.applicant_access_events where applicant_id = $1 order by seq",
          [applicantId],
        )
      ).rows;

    async function rotate(applicantId: string, recoveryTokenHash: string) {
      const newToken = generateResumeToken();
      const newId = generateResumeTokenId();
      const result = await client.rpc("consume_applicant_recovery_token", {
        p_token_hash: recoveryTokenHash,
        p_new_resume_token_id: newId,
        p_new_resume_token_hash: hashResumeToken(newToken),
      });
      expectRpcSuccess(result);
      return newId;
    }

    async function insertRecoveryToken(applicantId: string): Promise<{ id: string; hash: string }> {
      const hash = sha256Hex(randomUUID());
      const { rows } = await pool.query(
        "insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at) values ($1, $2, now() + interval '1 hour') returning id",
        [applicantId, hash],
      );
      return { id: rows[0].id, hash };
    }

    test("/start: one applicant_created / self_start event (inferred_shape) that names the session", async () => {
      const a = await createSyntheticApplicant(client);
      tracker.track(a.applicantId);
      const rows = await events(a.applicantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ event_type: "applicant_created", access_method: "self_start", basis: "inferred_shape", resume_token_id: a.resumeTokenId, recovery_token_id: null });
    });

    test("self-service recovery link: session_established / recovery_link (inferred_residual), session id rotated", async () => {
      const a = await createSyntheticApplicant(client);
      tracker.track(a.applicantId);
      const token = await insertRecoveryToken(a.applicantId);
      const newSessionId = await rotate(a.applicantId, token.hash);
      const rows = await events(a.applicantId);
      expect(rows.map((r) => [r.event_type, r.access_method, r.basis])).toEqual([
        ["applicant_created", "self_start", "inferred_shape"],
        ["session_established", "recovery_link", "inferred_residual"],
      ]);
      expect(rows[1]).toMatchObject({ resume_token_id: newSessionId, recovery_token_id: token.id });
    });

    test("document reminder and invitation reminder links are recognised through their recorded reference", async () => {
      const a = await createSyntheticApplicant(client);
      tracker.track(a.applicantId);
      for (const [reminderType, expectedMethod] of [
        ["automatic_reminder", "document_reminder_link"],
        ["office_missing_documents_request", "document_reminder_link"],
        ["invitation_reminder", "invitation_reminder_link"],
      ] as const) {
        const token = await insertRecoveryToken(a.applicantId);
        await pool.query(
          `insert into public.applicant_document_reminders (applicant_id, reminder_type, status, recipient_email, missing_document_types, recovery_token_id)
           values ($1, $2, 'sent', 'r@example.invalid', $3, $4)`,
          [a.applicantId, reminderType, reminderType === "invitation_reminder" ? "{}" : "{school_certificate}", token.id],
        );
        await rotate(a.applicantId, token.hash);
        const last = (await events(a.applicantId)).at(-1)!;
        expect(last).toMatchObject({ event_type: "session_established", access_method: expectedMethod, basis: "recorded_reference", recovery_token_id: token.id });
      }
    });

    test("Zvoove import then invitation link: zvoove_import (inferred_shape) then invitation_link (recorded_reference)", async () => {
      counter += 1;
      const resourceId = `${prefix}${counter}`;
      const inboundId = await insertPipelineReadyInboundRow(pool, resourceId);
      extraCandidateIds.push(inboundId);
      const claim = expectRpcSuccess(await client.rpc("zvoove_inbound_claim_candidate", { p_id: inboundId })) as { claim_token: string }[];
      const importRows = expectRpcSuccess(
        await client.rpc("zvoove_inbound_import_candidate", {
          p_inbound_candidate_id: inboundId,
          p_claim_token: claim[0].claim_token,
          p_personalnummer: resourceId,
          p_zvoove_resource_id: resourceId,
          p_zvoove_office_id: 100,
          p_first_name: "Erika",
          p_last_name: `Import${prefix}`,
          p_email: `ein-${randomUUID()}@example.invalid`,
          p_phone: null,
          p_resume_token_hash: randomUUID().replace(/-/g, "").padEnd(64, "0"),
          p_personalnummer_source: "candidate_id",
        }),
      ) as { applicant_id: string }[];
      const applicantId = importRows[0].applicant_id;
      extraApplicantIds.push(applicantId);

      const created = await events(applicantId);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ event_type: "applicant_created", access_method: "zvoove_import", basis: "inferred_shape", resume_token_id: null });

      await pool.query(
        "insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status) values ($1, $2, 'pending') on conflict (zvoove_inbound_candidate_id) do nothing",
        [inboundId, applicantId],
      );
      const invitationId = (await pool.query("select id from public.applicant_invitations where zvoove_inbound_candidate_id = $1", [inboundId])).rows[0].id;
      const rawToken = randomUUID();
      const claimed = expectRpcSuccess(await client.rpc("claim_zvoove_invitation", { p_id: invitationId })) as { claim_token: string }[];
      const attempt = expectRpcSuccess(
        await client.rpc("create_zvoove_invitation_attempt", {
          p_invitation_id: invitationId,
          p_claim_token: claimed[0].claim_token,
          p_token_hash: sha256Hex(rawToken),
          p_expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        }),
      ) as { attempt_id: string; recovery_token_id: string }[];
      expectRpcSuccess(
        await client.rpc("finalize_zvoove_invitation_attempt", {
          p_attempt_id: attempt[0].attempt_id,
          p_claim_token: claimed[0].claim_token,
          p_status: "sent",
          p_error_code: null,
        }),
      );

      const sessionId = await rotate(applicantId, sha256Hex(rawToken));
      const rows = await events(applicantId);
      expect(rows.map((r) => [r.event_type, r.access_method, r.basis])).toEqual([
        ["applicant_created", "zvoove_import", "inferred_shape"],
        ["session_established", "invitation_link", "recorded_reference"],
      ]);
      expect(rows[1]).toMatchObject({ resume_token_id: sessionId, recovery_token_id: attempt[0].recovery_token_id });

      // Submit through the imported applicant's NEW session: origin, first session and submission session differ.
      expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
      expectRpcSuccess(await saveValidAddress(client, applicantId));
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { desiredStartDate: "2027-01-01" }));
      expectRpcSuccess(await saveValidBankDetails(client, applicantId));
      expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
      expectRpcSuccess(await submitV2(applicantId, sessionId));
      const access = (await loadSubmission(applicantId))!.snapshot.access;
      expect(access.origin).toMatchObject({ status: "recorded", method: "zvoove_import", basis: "inferred_shape" });
      expect(access.first_session).toMatchObject({ status: "recorded", method: "invitation_link", basis: "recorded_reference" });
      expect(access.submission_session).toMatchObject({ status: "recorded", method: "invitation_link", basis: "recorded_reference" });
      expect(access.sessions_established).toBe(1);
    });

    test("self-start applicant who later used a recovery link: origin, first session and submission session are distinguished", async () => {
      const a = await applicant();
      const token = await insertRecoveryToken(a.applicantId);
      const sessionId = await rotate(a.applicantId, token.hash);
      expectRpcSuccess(await submitV2(a.applicantId, sessionId));
      const access = (await loadSubmission(a.applicantId))!.snapshot.access;
      expect(access.origin).toMatchObject({ method: "self_start", basis: "inferred_shape" });
      expect(access.first_session).toMatchObject({ method: "self_start", basis: "inferred_shape" });
      expect(access.submission_session).toMatchObject({ method: "recovery_link", basis: "inferred_residual" });
      expect(access.sessions_established).toBe(2);
      // The previous session id is no longer current: the strict entry point refuses it.
    });

    test("the old session id is refused after a rotation", async () => {
      const a = await applicant();
      const token = await insertRecoveryToken(a.applicantId);
      await rotate(a.applicantId, token.hash);
      const refused = await submitV2(a.applicantId, a.resumeTokenId);
      expect(refused.error?.hint).toBe("session_changed");
      expect(await countSubmissions(a.applicantId)).toBe(0);
    });

    test("an applicant created before the evidence existed has no events: origin and session read not_recorded, nothing is invented", async () => {
      const client2 = await pool.connect();
      const resumeToken = generateResumeToken();
      const resumeTokenId = generateResumeTokenId();
      let applicantId: string;
      try {
        await client2.query("begin");
        await client2.query("set local session_replication_role = replica"); // triggers do not fire: simulates a pre-existing row
        const { rows } = await client2.query("select public.create_applicant_session($1, $2, $3, $4) as id", [
          `ein-${randomUUID()}@example.invalid`,
          "+49 151 00000000",
          hashResumeToken(resumeToken),
          resumeTokenId,
        ]);
        applicantId = rows[0].id;
        await client2.query("commit");
      } catch (error) {
        await client2.query("rollback");
        throw error;
      } finally {
        client2.release();
      }
      tracker.track(applicantId);
      expect(await events(applicantId)).toHaveLength(0);

      expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
      expectRpcSuccess(await saveValidAddress(client, applicantId));
      expectRpcSuccess(await saveValidEmploymentV2(client, applicantId, { desiredStartDate: "2027-01-01" }));
      expectRpcSuccess(await saveValidBankDetails(client, applicantId));
      expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
      expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
      expectRpcSuccess(await submitV2(applicantId, resumeTokenId));
      const access = (await loadSubmission(applicantId))!.snapshot.access;
      expect(access).toEqual({
        origin: { status: "not_recorded" },
        first_session: { status: "not_recorded" },
        submission_session: { status: "not_recorded" },
        sessions_established: 0,
      });
    });

    test("event logging is fail-open: a failing evidence insert never blocks creating or recovering an applicant", async () => {
      const connection = await pool.connect();
      try {
        await connection.query("begin");
        await connection.query("alter table public.applicant_access_events add constraint tmp_always_fails check (false) not valid");
        const resumeTokenId = generateResumeTokenId();
        const { rows } = await connection.query("select public.create_applicant_session($1, $2, $3, $4) as id", [
          `ein-${randomUUID()}@example.invalid`,
          "+49 151 00000000",
          hashResumeToken(generateResumeToken()),
          resumeTokenId,
        ]);
        const applicantId = rows[0].id as string;
        const created = await connection.query("select count(*) from public.applicants where id = $1", [applicantId]);
        expect(Number(created.rows[0].count)).toBe(1);
        const logged = await connection.query("select count(*) from public.applicant_access_events where applicant_id = $1", [applicantId]);
        expect(Number(logged.rows[0].count)).toBe(0);

        // Recovery rotation inside the same failing environment also succeeds.
        const hash = sha256Hex(randomUUID());
        await connection.query("insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at) values ($1, $2, now() + interval '1 hour')", [applicantId, hash]);
        const rotated = await connection.query("select * from public.consume_applicant_recovery_token($1, $2, $3)", [hash, generateResumeTokenId(), hashResumeToken(generateResumeToken())]);
        expect(rotated.rowCount).toBe(1);
      } finally {
        await connection.query("rollback");
        connection.release();
      }
    });

    test("events created in ONE transaction keep a deterministic order through seq", async () => {
      const connection = await pool.connect();
      let applicantId = "";
      try {
        await connection.query("begin");
        const { rows } = await connection.query("select public.create_applicant_session($1, $2, $3, $4) as id", [
          `ein-${randomUUID()}@example.invalid`,
          "+49 151 00000000",
          hashResumeToken(generateResumeToken()),
          generateResumeTokenId(),
        ]);
        applicantId = rows[0].id;
        const hash = sha256Hex(randomUUID());
        await connection.query("insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at) values ($1, $2, now() + interval '1 hour')", [applicantId, hash]);
        await connection.query("select * from public.consume_applicant_recovery_token($1, $2, $3)", [hash, generateResumeTokenId(), hashResumeToken(generateResumeToken())]);
        await connection.query("commit");
      } catch (error) {
        await connection.query("rollback");
        throw error;
      } finally {
        connection.release();
      }
      tracker.track(applicantId);
      const rows = await events(applicantId);
      expect(rows.map((r) => r.event_type)).toEqual(["applicant_created", "session_established"]);
      expect(rows[0].occurred_at.getTime()).toBe(rows[1].occurred_at.getTime()); // identical timestamps ...
      expect(BigInt(rows[1].seq)).toBeGreaterThan(BigInt(rows[0].seq)); // ... ordered by seq
    });
  });
});
