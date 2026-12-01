import { afterAll, afterEach, beforeAll, describe, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { ensureTestAdminUser } from "../../helpers/admin-fixtures";
import { createSubmittedApplicant } from "../../helpers/receipt-fixtures";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import { BRANCH_VALUES } from "@/lib/data/branches";

// The Administrator acts in exactly the selected branch, for every branch.
const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

describe.skipIf(!hasIsolatedTestEnvironment)("Administrator in every branch", () => {
  let client: SupabaseClient;
  let pool: Pool;
  let adminId: string;
  const tracker = new TestApplicantTracker();
  const email = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    pool = createTestDatabasePool();
    adminId = (await ensureTestAdminUser(client, pool, { email, password: "Test-Password-1!" })).userId;
  });
  afterEach(async () => {
    await tracker.cleanup(client, pool);
  });
  afterAll(async () => {
    await deleteTestOfficeUser(client, email);
    await pool.end();
  });

  test.each(BRANCH_VALUES)("%s selected: reads and acts there, and reaches no other branch", async (branch) => {
    const own = await createSubmittedApplicant(client, tracker, { personal: { branch } });
    const act = (applicantId: string) =>
      client.rpc("office_set_applicant_operational_outcome", {
        p_applicant_id: applicantId,
        p_outcome: "nicht_angetreten",
        p_reason: "Test",
        p_office_user_id: adminId,
        p_office_branch: branch,
      });

    for (const other of BRANCH_VALUES.filter((b) => b !== branch)) {
      const foreign = await createSubmittedApplicant(client, tracker, { personal: { branch: other } });
      expectRpcError(
        await client.rpc("office_get_applicant_detail", { p_applicant_id: foreign.applicantId, p_office_branch: branch }),
        "P0002",
      );
      expectRpcError(await act(foreign.applicantId), "P0002");
    }
    expectRpcSuccess(await act(own.applicantId));
  }, 120_000);
});
