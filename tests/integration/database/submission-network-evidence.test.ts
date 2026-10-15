import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";
import { TestApplicantTracker } from "../../helpers/test-data";
import { CURRENT_FORM_CATALOG } from "@/lib/onboarding/form-catalog";
import { catalogCanonicalText, catalogSha256 } from "@/lib/onboarding/form-catalog-hash";
import { createHash } from "node:crypto";

// EIN-03: network evidence in the submission snapshot. Collection is OFF until the database owner
// activates it; these tests activate it ONLY for a private test privacy-notice version registered
// below, so no other suite's submissions are ever affected. Synthetic data and documentation-range
// addresses (RFC 5737 / RFC 3849) only.

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

const TEST_FORM_VERSION = "2098-01-01-v1";
const TEST_PRIVACY_VERSION = "test-network-evidence-2098-01-01";

type Json = Record<string, unknown>;

describe.skipIf(!hasIsolatedTestEnvironment)("submission network evidence (EIN-03)", { timeout: 60_000 }, () => {
  let client: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();

  // The current catalog with only its privacy-notice version changed: a distinct, registered version.
  const testCatalog = {
    ...CURRENT_FORM_CATALOG,
    privacy_notice: { ...CURRENT_FORM_CATALOG.privacy_notice, version: TEST_PRIVACY_VERSION },
  };
  const testCatalogHash = catalogSha256(testCatalog);

  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

  async function latestEvent(): Promise<string | null> {
    const r = await pool.query("select event_type from public.submission_network_evidence_events order by seq desc limit 1");
    return r.rows[0]?.event_type ?? null;
  }

  async function enable(overrides: Partial<Record<string, unknown>> = {}) {
    const args = {
      version: TEST_PRIVACY_VERSION,
      reference: "TEST-APPROVAL-0001",
      retention: "test: retention follows the evidence",
      viewers: "test: Office and Lohn",
      proxy: true,
      ...overrides,
    };
    return pool.query("select public.enable_submission_network_evidence($1, $2, $3, $4, $5)", [
      args.version,
      args.reference,
      args.retention,
      args.viewers,
      args.proxy,
    ]);
  }

  const disable = () => pool.query("select public.disable_submission_network_evidence('test cleanup')");

  async function submit(network: { ip?: string | null; ua?: string | null } | null, privacy = TEST_PRIVACY_VERSION) {
    const overrides: Json =
      privacy === TEST_PRIVACY_VERSION
        ? { p_form_version: TEST_FORM_VERSION, p_catalog_sha256: testCatalogHash, p_privacy_notice_version: privacy }
        : {};
    if (network) {
      overrides.p_client_ip = network.ip ?? null;
      overrides.p_user_agent = network.ua ?? null;
    }
    const a = await createSubmittedApplicant(client, tracker, { v2Overrides: overrides });
    const row = (
      await pool.query(
        "select snapshot_schema, snapshot, snapshot_canonical, snapshot_sha256, submitted_at from public.applicant_submissions where applicant_id = $1",
        [a.applicantId],
      )
    ).rows[0];
    return { applicantId: a.applicantId, row, network: row.snapshot.network as Json };
  }

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await pool.query(
      `insert into public.onboarding_form_versions (form_version, catalog_canonical, catalog, catalog_jcs_sha256)
       values ($1, $2::text, ($2::text)::jsonb, $3) on conflict (form_version) do nothing`,
      [TEST_FORM_VERSION, catalogCanonicalText(testCatalog), testCatalogHash],
    );
    if ((await latestEvent()) === "enabled") await disable();
  });

  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });

  afterAll(async () => {
    if ((await latestEvent()) === "enabled") await disable();
    await pool.end();
  });

  test("inactive: network arguments are ignored and the snapshot is exactly the previous /1 shape", async () => {
    const { row, network } = await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0" });
    expect(row.snapshot_schema).toBe("submission-snapshot/1");
    expect(row.snapshot.schema).toBe("submission-snapshot/1");
    expect(network).toEqual({ status: "not_collected", reason: "policy_pending" });
    expect(row.snapshot_canonical).not.toContain("203.0.113.7");
    expect(row.snapshot_canonical).not.toContain("TestBrowser");
  });

  test("a submission without network arguments (the previous call shape) is /1 as before", async () => {
    const { row, network } = await submit(null);
    expect(row.snapshot_schema).toBe("submission-snapshot/1");
    expect(network).toEqual({ status: "not_collected", reason: "policy_pending" });
  });

  describe("activation", () => {
    test("every approval is required; an unregistered privacy notice version is refused", async () => {
      await expect(enable({ version: "" })).rejects.toThrow(/every approval/);
      await expect(enable({ reference: "  " })).rejects.toThrow(/every approval/);
      await expect(enable({ retention: "" })).rejects.toThrow(/every approval/);
      await expect(enable({ viewers: "" })).rejects.toThrow(/every approval/);
      await expect(enable({ proxy: false })).rejects.toThrow(/every approval/);
      await expect(enable({ proxy: null })).rejects.toThrow(/every approval/);
      await expect(enable({ version: "no-such-privacy-version" })).rejects.toThrow(/not registered/);
    });

    test("no application role can activate, deactivate or build evidence", async () => {
      for (const rpc of [
        ["enable_submission_network_evidence", { p_privacy_notice_version: TEST_PRIVACY_VERSION, p_approval_reference: "x", p_retention_decision: "x", p_viewers_decision: "x", p_proxy_trust_verified: true }],
        ["disable_submission_network_evidence", { p_reason: "x" }],
        ["internal_build_network_evidence", { p_client_ip: "203.0.113.7", p_user_agent: "x", p_privacy_notice_version: TEST_PRIVACY_VERSION, p_evidence_level: "confirmed", p_now: new Date().toISOString() }],
      ] as const) {
        expect((await client.rpc(rpc[0], rpc[1])).error).not.toBeNull();
        expect((await anon.rpc(rpc[0], rpc[1])).error).not.toBeNull();
      }
      const acl = await pool.query(
        `select p.proname, p.proacl::text as acl from pg_proc p
         where p.proname in ('enable_submission_network_evidence','disable_submission_network_evidence','internal_build_network_evidence')`,
      );
      expect(acl.rows).toHaveLength(3);
      for (const row of acl.rows) expect(row.acl).not.toMatch(/service_role|anon|authenticated|(^|[{,])=X/);
    });

    test("the activation record is append-only and has no application grant", async () => {
      await enable();
      await expect(pool.query("update public.submission_network_evidence_events set approval_reference = 'x'")).rejects.toThrow(/immutable/);
      await expect(pool.query("delete from public.submission_network_evidence_events")).rejects.toThrow(/immutable/);
      await expect(pool.query("truncate public.submission_network_evidence_events")).rejects.toThrow(/immutable/);
      const grants = await pool.query(
        "select 1 from information_schema.role_table_grants where table_name = 'submission_network_evidence_events' and grantee in ('anon','authenticated','service_role')",
      );
      expect(grants.rows).toHaveLength(0);
      await disable();
    });
  });

  describe("active (for the test privacy notice version only)", () => {
    beforeAll(async () => {
      await enable();
    });
    afterAll(async () => {
      await disable();
    });

    test("collected: a valid address and User-Agent form a /2 snapshot whose hash is valid", async () => {
      const { row, network } = await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0 (Synthetic)" });
      expect(row.snapshot_schema).toBe("submission-snapshot/2");
      expect(row.snapshot.schema).toBe("submission-snapshot/2");
      expect(network).toMatchObject({
        status: "collected",
        reason: null,
        client_ip: "203.0.113.7",
        ip_source: "nginx_x_real_ip",
        user_agent: "TestBrowser/1.0 (Synthetic)",
        user_agent_status: "present",
        user_agent_truncated: false,
      });
      // Captured at the submission instant, in the same fixed UTC format as the snapshot's own times.
      expect(network.captured_at).toBe(row.snapshot.submitted_at);
      expect(row.snapshot_sha256).toBe(sha(row.snapshot_canonical));
      expect(JSON.parse(row.snapshot_canonical)).toEqual(row.snapshot);
    });

    test("a /2 snapshot differs from /1 only in schema and network", async () => {
      const v2 = await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0" });
      expect(Object.keys(v2.row.snapshot).sort()).toEqual(
        [
          "schema", "form_version", "catalog_sha256", "submitted_at", "applicant_ref", "context", "privacy_notice",
          "sections", "documents", "declarations", "access", "identity_assurance", "network", "capture",
        ].filter((key) => key in v2.row.snapshot).sort(),
      );
      // Another privacy version stays /1 under the same activation: same key set.
      const v1 = await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0" }, "2026-09-04-v1");
      expect(Object.keys(v1.row.snapshot).sort()).toEqual(Object.keys(v2.row.snapshot).sort());
    });

    test("IPv6 is stored in canonical form", async () => {
      expect((await submit({ ip: "2001:0DB8:0:0:0:0:0:1", ua: "UA" })).network.client_ip).toBe("2001:db8::1");
      expect((await submit({ ip: "2001:db8::1", ua: "UA" })).network.client_ip).toBe("2001:db8::1");
    });

    test("unavailable: a missing or invalid address is recorded as such and no address is stored", async () => {
      const cases: [string | null, string][] = [
        [null, "ip_missing"],
        ["   ", "ip_missing"],
        ["not-an-ip", "ip_invalid"],
        ["999.1.1.1", "ip_invalid"],
        ["203.0.113.7/24", "ip_invalid"],
        ["203.0.113.7, 198.51.100.9", "ip_invalid"],
        ["fe80::1%eth0", "ip_invalid"],
        ["127.0.0.1", "ip_invalid"],
        ["::1", "ip_invalid"],
        ["0.0.0.0", "ip_invalid"],
        ["::", "ip_invalid"],
        ["224.0.0.1", "ip_invalid"],
        ["ff02::1", "ip_invalid"],
        ["2001:db8::1".repeat(8), "ip_invalid"],
      ];
      for (const [ip, reason] of cases) {
        const { row, network } = await submit({ ip, ua: "TestBrowser/1.0" });
        expect(row.snapshot_schema).toBe("submission-snapshot/2");
        expect(network, String(ip)).toMatchObject({
          status: "unavailable",
          reason,
          client_ip: null,
          ip_source: null,
          user_agent: "TestBrowser/1.0",
        });
      }
    });

    test("User-Agent: bounded to 512 characters and flagged, control characters refused, empty is absent", async () => {
      expect((await submit({ ip: "203.0.113.7", ua: "x".repeat(512) })).network).toMatchObject({
        user_agent_truncated: false,
        user_agent_status: "present",
      });
      const truncated = (await submit({ ip: "203.0.113.7", ua: "ä".repeat(900) })).network;
      expect(truncated.user_agent_truncated).toBe(true);
      expect((truncated.user_agent as string).length).toBe(512);
      expect((await submit({ ip: "203.0.113.7", ua: "bad\u0007agent" })).network).toMatchObject({
        user_agent: null,
        user_agent_status: "invalid",
      });
      expect((await submit({ ip: "203.0.113.7", ua: "line\nbreak" })).network).toMatchObject({ user_agent_status: "invalid" });
      expect((await submit({ ip: "203.0.113.7", ua: "" })).network).toMatchObject({ user_agent: null, user_agent_status: "absent" });
      expect((await submit({ ip: "203.0.113.7", ua: null })).network).toMatchObject({ user_agent: null, user_agent_status: "absent" });
      // A missing User-Agent never blocks collecting a valid address.
      expect((await submit({ ip: "203.0.113.7", ua: null })).network.status).toBe("collected");
    });

    test("only for the privacy notice version the activation names", async () => {
      const other = await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0" }, "2026-09-04-v1");
      expect(other.row.snapshot_schema).toBe("submission-snapshot/1");
      expect(other.network).toEqual({ status: "not_collected", reason: "policy_pending" });
    });

    test("legacy (five-argument) submissions never collect", async () => {
      const a = await createSubmittedApplicant(client, tracker, { evidence: "legacy" });
      const row = (await pool.query("select snapshot_schema, snapshot from public.applicant_submissions where applicant_id = $1", [a.applicantId])).rows[0];
      expect(row.snapshot_schema).toBe("submission-snapshot/1");
      expect(row.snapshot.network).toEqual({ status: "not_collected", reason: "policy_pending" });
    });

    test("an earlier /1 snapshot is untouched by activation and still immutable", async () => {
      const before = await pool.query("select count(*)::int as n, md5(string_agg(id::text || snapshot_sha256 || snapshot_canonical || snapshot_schema, ',' order by id)) as h from public.applicant_submissions where snapshot_schema = 'submission-snapshot/1'");
      await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0" });
      const after = await pool.query("select count(*)::int as n, md5(string_agg(id::text || snapshot_sha256 || snapshot_canonical || snapshot_schema, ',' order by id)) as h from public.applicant_submissions where snapshot_schema = 'submission-snapshot/1'");
      expect(after.rows[0].h).toBe(before.rows[0].h);
      await expect(pool.query("update public.applicant_submissions set snapshot_schema = 'submission-snapshot/2'")).rejects.toThrow(/immutable/);
    });
  });

  test("after deactivation new submissions are /1 again", async () => {
    await enable();
    await disable();
    const { row, network } = await submit({ ip: "203.0.113.7", ua: "TestBrowser/1.0" });
    expect(row.snapshot_schema).toBe("submission-snapshot/1");
    expect(network).toEqual({ status: "not_collected", reason: "policy_pending" });
  });

  test("the schema check admits /1 and /2 and nothing else", async () => {
    await expect(
      pool.query(
        `insert into public.applicant_submissions
           (applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version, evidence_level, snapshot_canonical, snapshot, snapshot_sha256)
         values (gen_random_uuid(), now(), 'submission-snapshot/3', $1, 'x', 'confirmed', '{}', '{}', $2)`,
        [TEST_FORM_VERSION, sha("{}")],
      ),
    ).rejects.toThrow(/snapshot_schema_check|violates/);
  });
});
