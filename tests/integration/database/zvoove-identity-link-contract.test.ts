import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant } from "../../helpers/applicant-fixtures";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";

// The verified employee resolver (lib/zvoove/outbound/verified-employee-resolver.ts) depends on exactly this
// database contract: service_role reads the applicant's link INCLUDING the stored Personalnummer through
// zvoove_get_link_by_applicant and its provenance through a column grant, while neither is reachable by
// anon/authenticated and the Personalnummer column is not directly selectable.
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";
const OFFICE = 910505;

describe.skipIf(!hasIsolatedTestEnvironment)("verified resolver: identity link database contract", () => {
  let service: SupabaseClient;
  let anon: SupabaseClient;
  let pool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(async () => {
    service = createTestServiceRoleClient();
    anon = createTestAnonClient();
    pool = createTestDatabasePool();
    await pool.query(`insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, 'Mannheim') on conflict do nothing`, [OFFICE]);
  });
  afterEach(async () => {
    await tracker.cleanup(service, pool);
  });
  afterAll(async () => {
    await pool.query(`delete from public.zvoove_office_branches where zvoove_office_id = $1`, [OFFICE]);
    await pool.end();
  });

  async function linked(source: "candidate_id" | "external_payroll_employee_number", type: "candidate" | "employee") {
    const { applicantId } = await createSubmittedApplicant(service, tracker);
    const personalnummer = `idl-${randomUUID()}`;
    await pool.query(
      `insert into public.zvoove_links (applicant_id, personalnummer, personalnummer_source, resource_type, zvoove_resource_id, zvoove_office_id, branch)
       values ($1, $2, $3, $4, '300000009', $5, 'Mannheim')`,
      [applicantId, personalnummer, source, type, OFFICE],
    );
    return { applicantId, personalnummer };
  }

  test("service_role reads personalnummer, type, resource id and provenance for exactly that applicant", async () => {
    const { applicantId, personalnummer } = await linked("candidate_id", "candidate");
    const rpc = await service.rpc("zvoove_get_link_by_applicant", { p_applicant_id: applicantId });
    expect(rpc.error).toBeNull();
    expect(rpc.data).toHaveLength(1);
    expect(rpc.data[0]).toMatchObject({ personalnummer, resource_type: "candidate", zvoove_resource_id: "300000009" });
    const source = await service.from("zvoove_links").select("personalnummer_source").eq("applicant_id", applicantId).maybeSingle();
    expect(source.error).toBeNull();
    expect(source.data?.personalnummer_source).toBe("candidate_id");
  });

  test("an applicant without a link yields no row (resolver: unavailable)", async () => {
    const { applicantId } = await createSyntheticApplicant(service);
    tracker.track(applicantId);
    const rpc = await service.rpc("zvoove_get_link_by_applicant", { p_applicant_id: applicantId });
    expect(rpc.error).toBeNull();
    expect(rpc.data).toHaveLength(0);
  });

  test("the Personalnummer column is not directly selectable, and anon reaches nothing", async () => {
    const { applicantId } = await linked("external_payroll_employee_number", "employee");
    const direct = await service.from("zvoove_links").select("personalnummer").eq("applicant_id", applicantId);
    expect(direct.error).not.toBeNull();
    const viaAnonRpc = await anon.rpc("zvoove_get_link_by_applicant", { p_applicant_id: applicantId });
    expect(viaAnonRpc.error).not.toBeNull();
    const viaAnonTable = await anon.from("zvoove_links").select("personalnummer_source").eq("applicant_id", applicantId);
    expect(viaAnonTable.error !== null || (viaAnonTable.data ?? []).length === 0).toBe(true);
  });
});
