import { randomUUID } from "node:crypto";
import { afterEach, afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestAnonClient, createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, saveValidPersonalData } from "../../helpers/applicant-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// A Zvoove office id that is deliberately never seeded by the
// migration (only 100 is) — used to prove an unmapped office is
// rejected, without needing any extra setup.
const UNMAPPED_OFFICE_ID = 987654321;

// A second, test-only office→branch mapping (Hannover), inserted
// directly via the privileged pool since zvoove_office_branches is
// ops-managed config data with no INSERT grant for service_role or any
// RPC to write it — exactly like this suite's sibling
// branch-access-control.test.ts creates a temp table via dbPool for
// scenarios the application layer has no endpoint for. Used only to
// prove that a real, valid mapping for the *wrong* branch is still
// rejected when linked against a Mannheim applicant.
const HANNOVER_TEST_OFFICE_ID = 900001;

function personalnummer(): string {
  return `zvoove-test-${Date.now()}-${randomUUID()}`;
}

describe.skipIf(!hasIsolatedTestEnvironment)("zvoove_links — linkage schema & office→branch mapping (T1)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    await dbPool.query(
      "insert into public.zvoove_office_branches (zvoove_office_id, branch) values ($1, $2) on conflict do nothing",
      [HANNOVER_TEST_OFFICE_ID, "Hannover"],
    );
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await dbPool.query("delete from public.zvoove_office_branches where zvoove_office_id = $1", [
      HANNOVER_TEST_OFFICE_ID,
    ]);
  });

  /** A fully-branched applicant, ready to be linked (Personal Data step done). */
  async function applicantInBranch(branch: Branch): Promise<string> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    expectRpcSuccess(
      await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch }),
    );
    return applicantId;
  }

  function createLink(
    applicantId: string,
    overrides: {
      personalnummer?: string;
      resourceType?: string;
      zvooveResourceId?: string | null;
      zvooveOfficeId?: number;
    } = {},
  ) {
    return client.rpc("zvoove_create_link", {
      p_applicant_id: applicantId,
      p_personalnummer: overrides.personalnummer ?? personalnummer(),
      p_resource_type: overrides.resourceType ?? "candidate",
      p_zvoove_resource_id: overrides.zvooveResourceId ?? null,
      p_zvoove_office_id: overrides.zvooveOfficeId ?? 100,
    });
  }

  describe("zvoove_create_link — creation", () => {
    test("creates a link for a branched applicant and returns the full row", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const pnr = personalnummer();

      const rows = expectRpcSuccess(
        await createLink(applicantId, { personalnummer: pnr, resourceType: "candidate", zvooveOfficeId: 100 }),
      ) as Array<Record<string, unknown>>;

      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.applicant_id).toBe(applicantId);
      expect(row.personalnummer).toBe(pnr);
      expect(row.resource_type).toBe("candidate");
      expect(row.zvoove_resource_id).toBeNull();
      expect(row.zvoove_office_id).toBe(100);
      expect(row.branch).toBe("Mannheim");
      expect(row.id).toBeTruthy();
      expect(row.created_at).toBeTruthy();
      expect(row.updated_at).toBeTruthy();
    });

    test("stores personalnummer verbatim as text, including leading zeros", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const pnr = "0100007136";

      const rows = expectRpcSuccess(await createLink(applicantId, { personalnummer: pnr })) as Array<
        Record<string, unknown>
      >;
      expect(rows[0].personalnummer).toBe("0100007136");

      const { data } = await client.from("zvoove_links").select("personalnummer").eq("applicant_id", applicantId);
      expect(data![0].personalnummer).toBe("0100007136");
    });

    test("nullable zvoove_resource_id is accepted and stored as null", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const rows = expectRpcSuccess(await createLink(applicantId, { zvooveResourceId: null })) as Array<
        Record<string, unknown>
      >;
      expect(rows[0].zvoove_resource_id).toBeNull();
    });

    test("a non-null zvoove_resource_id is accepted and stored as given, independent of personalnummer", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const rows = expectRpcSuccess(
        await createLink(applicantId, { personalnummer: "100007136", zvooveResourceId: "different-id-999" }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].zvoove_resource_id).toBe("different-id-999");
    });

    test("defaults personalnummer_source to external_payroll_employee_number for a link not created via inbound import (Ticket 1)", async () => {
      // zvoove_create_link's own RETURNS TABLE predates this column and
      // deliberately isn't extended by this ticket (it has no
      // application caller and no resolution logic of its own — see the
      // migration's header) — verified directly against the table
      // instead of the RPC's return shape.
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcSuccess(await createLink(applicantId));

      const { data } = await client
        .from("zvoove_links")
        .select("personalnummer_source")
        .eq("applicant_id", applicantId)
        .single();
      expect(data!.personalnummer_source).toBe("external_payroll_employee_number");
    });

    test.each(["candidate", "employee"])("resource_type accepts %s", async (resourceType) => {
      const applicantId = await applicantInBranch("Mannheim");
      const rows = expectRpcSuccess(await createLink(applicantId, { resourceType })) as Array<
        Record<string, unknown>
      >;
      expect(rows[0].resource_type).toBe(resourceType);
    });

    test("an invalid resource_type is rejected with P0004 and creates no row", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const result = await createLink(applicantId, { resourceType: "bewerber" });
      expectRpcError(result, "P0004");

      const { data } = await client.from("zvoove_links").select("id").eq("applicant_id", applicantId);
      expect(data).toEqual([]);
    });

    test("a blank personalnummer is rejected with P0004", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcError(await createLink(applicantId, { personalnummer: "   " }), "P0004");
    });

    test("an applicant with no branch set yet is rejected with P0004", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      expectRpcError(await createLink(applicantId), "P0004");
    });

    test("a nonexistent applicant is rejected with P0002", async () => {
      expectRpcError(
        await createLink("00000000-0000-0000-0000-000000000000"),
        "P0002",
      );
    });
  });

  describe("zvoove_create_link — uniqueness", () => {
    test("one applicant cannot have two zvoove links", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcSuccess(await createLink(applicantId));

      expectRpcError(await createLink(applicantId), "P0003");

      const { data } = await client.from("zvoove_links").select("id").eq("applicant_id", applicantId);
      expect(data).toHaveLength(1);
    });

    test("one personalnummer cannot link to two different applicants", async () => {
      const pnr = personalnummer();
      const firstApplicantId = await applicantInBranch("Mannheim");
      const secondApplicantId = await applicantInBranch("Mannheim");

      expectRpcSuccess(await createLink(firstApplicantId, { personalnummer: pnr }));
      expectRpcError(await createLink(secondApplicantId, { personalnummer: pnr }), "P0003");

      const { data } = await client.from("zvoove_links").select("applicant_id").eq("personalnummer", pnr);
      expect(data).toHaveLength(1);
      expect(data![0].applicant_id).toBe(firstApplicantId);
    });
  });

  describe("office→branch consistency — database-enforced", () => {
    test("an unmapped zvoove_office_id is rejected with P0004 and creates no row", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const result = await createLink(applicantId, { zvooveOfficeId: UNMAPPED_OFFICE_ID });
      expectRpcError(result, "P0004");

      const { data } = await client.from("zvoove_links").select("id").eq("applicant_id", applicantId);
      expect(data).toEqual([]);
    });

    test("a Mannheim applicant cannot be linked through a Hannover-mapped office (cross-branch rejected)", async () => {
      const mannheimApplicantId = await applicantInBranch("Mannheim");

      const result = await createLink(mannheimApplicantId, { zvooveOfficeId: HANNOVER_TEST_OFFICE_ID });
      expectRpcError(result, "P0004");

      const { data } = await client.from("zvoove_links").select("id").eq("applicant_id", mannheimApplicantId);
      expect(data).toEqual([]);
    });

    test("a Hannover applicant CAN be linked through the Hannover-mapped office", async () => {
      const hannoverApplicantId = await applicantInBranch("Hannover");

      const rows = expectRpcSuccess(
        await createLink(hannoverApplicantId, { zvooveOfficeId: HANNOVER_TEST_OFFICE_ID }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].branch).toBe("Hannover");
    });

    test("once linked, the applicant's branch cannot be silently changed away from the linked branch", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcSuccess(await createLink(applicantId));

      const result = await saveValidPersonalData(client, applicantId, {
        nationality: "Deutschland",
        branch: "Hannover",
      });
      expect(result.error).not.toBeNull();

      const { data } = await client.from("zvoove_links").select("branch").eq("applicant_id", applicantId);
      expect(data![0].branch).toBe("Mannheim");
    });
  });

  describe("zvoove_office_branches — seed mapping", () => {
    test("office 100 maps to Mannheim", async () => {
      const { data } = await client
        .from("zvoove_office_branches")
        .select("branch")
        .eq("zvoove_office_id", 100)
        .single();
      expect(data!.branch).toBe("Mannheim");
    });

    test("anon cannot read zvoove_office_branches", async () => {
      const anon = createTestAnonClient();
      const { error } = await anon.from("zvoove_office_branches").select("*").limit(1);
      expect(error).not.toBeNull();
    });
  });

  describe("lookups", () => {
    test("zvoove_get_link_by_personalnummer resolves an existing link", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const pnr = personalnummer();
      expectRpcSuccess(await createLink(applicantId, { personalnummer: pnr }));

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_get_link_by_personalnummer", { p_personalnummer: pnr }),
      ) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0].applicant_id).toBe(applicantId);
    });

    test("zvoove_get_link_by_personalnummer returns no rows (not an error) when unlinked", async () => {
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_get_link_by_personalnummer", { p_personalnummer: personalnummer() }),
      ) as unknown[];
      expect(rows).toEqual([]);
    });

    test("zvoove_get_link_by_applicant resolves an existing link", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcSuccess(await createLink(applicantId));

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_get_link_by_applicant", { p_applicant_id: applicantId }),
      ) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0].applicant_id).toBe(applicantId);
    });

    test("zvoove_get_link_by_applicant returns no rows (not an error) when unlinked", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_get_link_by_applicant", { p_applicant_id: applicantId }),
      ) as unknown[];
      expect(rows).toEqual([]);
    });
  });

  describe("zvoove_update_link_resource — trusted resource-cache update, keyed by applicant_id", () => {
    test("updates resource_type and zvoove_resource_id for an existing link", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const pnr = personalnummer();
      expectRpcSuccess(await createLink(applicantId, { personalnummer: pnr, resourceType: "candidate" }));

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_update_link_resource", {
          p_applicant_id: applicantId,
          p_resource_type: "employee",
          p_zvoove_resource_id: "100006887",
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].resource_type).toBe("employee");
      expect(rows[0].zvoove_resource_id).toBe("100006887");

      const { data } = await client
        .from("zvoove_links")
        .select("resource_type, zvoove_resource_id, personalnummer, zvoove_office_id, branch")
        .eq("applicant_id", applicantId)
        .single();
      expect(data!.resource_type).toBe("employee");
      expect(data!.zvoove_resource_id).toBe("100006887");
      // Everything else on the row is untouched by this RPC.
      expect(data!.personalnummer).toBe(pnr);
      expect(data!.zvoove_office_id).toBe(100);
      expect(data!.branch).toBe("Mannheim");
    });

    test("rejects an invalid resource_type with P0004", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcSuccess(await createLink(applicantId));

      expectRpcError(
        await client.rpc("zvoove_update_link_resource", {
          p_applicant_id: applicantId,
          p_resource_type: "bewerber",
          p_zvoove_resource_id: null,
        }),
        "P0004",
      );
    });

    test("a nonexistent applicant (or one with no link) is rejected with P0002", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcError(
        await client.rpc("zvoove_update_link_resource", {
          p_applicant_id: applicantId,
          p_resource_type: "employee",
          p_zvoove_resource_id: null,
        }),
        "P0002",
      );
    });
  });

  describe("cascade deletion", () => {
    test("deleting an applicant cascades its zvoove_links row", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      expectRpcSuccess(
        await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Mannheim" }),
      );
      expectRpcSuccess(await createLink(applicantId));

      await dbPool.query("delete from public.applicants where id = $1", [applicantId]);

      const { data } = await client.from("zvoove_links").select("id").eq("applicant_id", applicantId);
      expect(data).toEqual([]);
    });
  });

  describe("existing applicant flows remain unaffected", () => {
    test("update_personal_data can still freely change branch when no zvoove_links row exists", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      expectRpcSuccess(
        await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Hannover" }),
      );
      expectRpcSuccess(
        await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch: "Stuttgart" }),
      );

      const { data } = await client.from("applicant_profiles").select("branch").eq("applicant_id", applicantId).single();
      expect(data!.branch).toBe("Stuttgart");
    });

    test("submit_applicant_onboarding is unaffected by the new schema", async () => {
      const applicantId = await applicantInBranch("Mannheim");
      const result = await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: false,
        p_privacy_notice_version: "v1",
      });
      // Completeness (address/employment/bank/etc.) isn't filled by
      // applicantInBranch, so this legitimately fails with P0004 —
      // the point of this test is only that it fails for the *same*
      // pre-existing reason as before this migration, not a new one
      // (e.g. not a constraint violation from this ticket's changes).
      expectRpcError(result, "P0004");
    });
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("zvoove_links tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
