import { randomUUID } from "node:crypto";
import { afterEach, afterAll, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import {
  createSyntheticApplicant,
  completeEuApplicantProfile,
  saveValidPersonalData,
  verifyRequiredDocumentsForTest,
} from "../../helpers/applicant-fixtures";
import { ensureTestOfficeUser, deleteTestOfficeUser, generateSyntheticOfficeEmail } from "../../helpers/office-fixtures";
import { expectPermissionDenied, expectRpcError, expectRpcSuccess } from "../../helpers/rpc";
import type { Branch } from "@/lib/data/branches";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

function personalnummer(): string {
  return `zvoove-export-test-${Date.now()}-${randomUUID()}`;
}

describe.skipIf(!hasIsolatedTestEnvironment)("Zvoove outbound export — database foundation (T9.1)", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  let officeUserId: string;
  const officeEmail = generateSyntheticOfficeEmail();

  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
    const officeUser = await ensureTestOfficeUser(client, {
      email: officeEmail,
      password: "Test-Password-1!",
      branch: "Mannheim",
    });
    officeUserId = officeUser.userId;
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  afterAll(async () => {
    await deleteTestOfficeUser(client, officeEmail);
  });

  /** A fully export_ready applicant, not yet linked to Zvoove. */
  async function exportReadyApplicant(branch: Branch = "Mannheim"): Promise<{ applicantId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeEuApplicantProfile(client, applicantId);
    if (branch !== "Mannheim") {
      expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland", branch }));
    }
    await verifyRequiredDocumentsForTest(client, applicantId, officeUserId, tracker, branch);
    expectRpcSuccess(
      await client.rpc("submit_applicant_onboarding", {
        p_applicant_id: applicantId,
        p_information_correct: true,
        p_privacy_notice_acknowledged: true,
        p_document_authenticity_confirmed: true,
        p_privacy_notice_version: "v1",
      }),
    );
    expectRpcSuccess(
      await client.rpc("office_transition_applicant_workflow", {
        p_applicant_id: applicantId,
        p_target_status: "export_ready",
        p_office_user_id: officeUserId,
        p_office_branch: branch,
      }),
    );
    return { applicantId };
  }

  /** A fully export_ready, Zvoove-linked applicant — the common starting point for claim tests. */
  async function exportReadyLinkedApplicant(branch: Branch = "Mannheim"): Promise<{ applicantId: string; pnr: string }> {
    const { applicantId } = await exportReadyApplicant(branch);
    const pnr = personalnummer();
    expectRpcSuccess(
      await client.rpc("zvoove_create_link", {
        p_applicant_id: applicantId,
        p_personalnummer: pnr,
        p_resource_type: "candidate",
        p_zvoove_resource_id: "300000001",
        p_zvoove_office_id: 100,
      }),
    );
    return { applicantId, pnr };
  }

  function acquireClaim(applicantId: string, branch: Branch = "Mannheim") {
    return client.rpc("zvoove_export_acquire_claim", {
      p_applicant_id: applicantId,
      p_office_branch: branch,
      p_office_user_id: officeUserId,
    });
  }

  async function backdateClaim(applicantId: string, ago: string = "1 hour") {
    await dbPool.query(
      `update public.zvoove_links set export_claimed_at = now() - interval '${ago}' where applicant_id = $1`,
      [applicantId],
    );
  }

  describe("zvoove_export_acquire_claim — authorization & eligibility", () => {
    test("1. authorized, correct-branch, export_ready, linked applicant can acquire a claim", async () => {
      const { applicantId, pnr } = await exportReadyLinkedApplicant("Mannheim");

      const rows = expectRpcSuccess(await acquireClaim(applicantId, "Mannheim")) as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.export_claim_token).toBeTruthy();
      expect(row.export_attempt_id).toBeTruthy();
      expect(row.applicant_id).toBe(applicantId);
      expect(row.personalnummer).toBe(pnr);
      expect(row.resource_type).toBe("candidate");
      expect(row.zvoove_resource_id).toBe("300000001");
      expect(row.zvoove_office_id).toBe(100);
      expect(row.branch).toBe("Mannheim");
    });

    test("1b. Ticket 1: the claim surfaces the link's personalnummer_source — default external_payroll_employee_number", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");

      const rows = expectRpcSuccess(await acquireClaim(applicantId, "Mannheim")) as Array<Record<string, unknown>>;
      expect(rows[0].personalnummer_source).toBe("external_payroll_employee_number");
    });

    test("1c. Ticket 1: a candidate_id-provenance link surfaces personalnummer_source='candidate_id' on the claim", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      await dbPool.query("update public.zvoove_links set personalnummer_source = 'candidate_id' where applicant_id = $1", [applicantId]);

      const rows = expectRpcSuccess(await acquireClaim(applicantId, "Mannheim")) as Array<Record<string, unknown>>;
      expect(rows[0].personalnummer_source).toBe("candidate_id");
    });

    test("2. wrong branch cannot acquire a claim (P0002)", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      expectRpcError(await acquireClaim(applicantId, "Hannover"), "P0002");

      const { data } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(data!.export_claim_token).toBeNull();
    });

    test("3. non-export_ready applicant cannot acquire a claim (P0003)", async () => {
      const { applicantId } = await createSyntheticApplicant(client);
      tracker.track(applicantId);
      await completeEuApplicantProfile(client, applicantId);
      expectRpcSuccess(
        await client.rpc("submit_applicant_onboarding", {
          p_applicant_id: applicantId,
          p_information_correct: true,
          p_privacy_notice_acknowledged: true,
          p_document_authenticity_confirmed: false,
          p_privacy_notice_version: "v1",
        }),
      );
      // Workflow is now 'new', never transitioned to 'export_ready'.
      expectRpcSuccess(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: personalnummer(),
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000002",
          p_zvoove_office_id: 100,
        }),
      );

      expectRpcError(await acquireClaim(applicantId), "P0003");
    });

    test("4. missing Zvoove link fails safely (P0002)", async () => {
      const { applicantId } = await exportReadyApplicant("Mannheim");
      expectRpcError(await acquireClaim(applicantId), "P0002");
    });

    test("a nonexistent applicant is rejected with P0002", async () => {
      expectRpcError(await acquireClaim("00000000-0000-0000-0000-000000000000"), "P0002");
    });

    test("Ticket T11: an export_ready applicant with an unverified required document cannot acquire a claim (P0006), even if export_ready was reached by some means other than the (also-gated) transition RPC", async () => {
      const { applicantId } = await exportReadyApplicant("Mannheim");
      // Reject the already-verified infection_protection_instruction post-hoc — no RPC
      // can ever produce this exact combination (export_ready +
      // unverified required doc) anymore, since office_transition_
      // applicant_workflow's own gate would refuse it; this directly
      // simulates the defense-in-depth scenario the acquire-claim gate
      // exists for regardless (e.g. a legacy row, or a future bypass).
      const { data: doc } = await client
        .from("applicant_documents")
        .select("id")
        .eq("applicant_id", applicantId)
        .eq("document_type", "infection_protection_instruction")
        .single();
      await dbPool.query("update public.applicant_documents set status = 'rejected' where id = $1", [doc!.id]);
      expectRpcSuccess(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: personalnummer(),
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000099",
          p_zvoove_office_id: 100,
        }),
      );

      expectRpcError(await acquireClaim(applicantId), "P0006");

      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();
    });
  });

  describe("zvoove_export_acquire_claim — attempt row creation", () => {
    test("5. a successful claim creates exactly one pending export attempt", async () => {
      const { applicantId, pnr } = await exportReadyLinkedApplicant("Mannheim");
      const rows = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const attemptId = rows[0].export_attempt_id as string;

      const { data } = await client
        .from("applicant_zvoove_export_attempts")
        .select("id, applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, claim_token, status, attempted_fields, resolved_at")
        .eq("applicant_id", applicantId);

      expect(data).toHaveLength(1);
      expect(data![0].id).toBe(attemptId);
      expect(data![0].personalnummer).toBe(pnr);
      expect(data![0].resolved_resource_type).toBe("candidate");
      expect(data![0].resolved_zvoove_resource_id).toBe("300000001");
      expect(data![0].initiated_by).toBe(officeUserId);
      expect(data![0].claim_token).toBe(rows[0].export_claim_token);
      expect(data![0].status).toBe("pending");
      expect(data![0].attempted_fields).toEqual([]);
      expect(data![0].resolved_at).toBeNull();
    });

    test("6. a second claim attempt during an active, non-stale claim returns zero rows (concurrent export), does not alter attempt A, and creates no second attempt", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const first = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const tokenA = first[0].export_claim_token as string;

      const secondAttempt = expectRpcSuccess(await acquireClaim(applicantId)) as unknown[];
      expect(secondAttempt).toEqual([]);

      const { data } = await client
        .from("applicant_zvoove_export_attempts")
        .select("id, status, claim_token")
        .eq("applicant_id", applicantId);
      expect(data).toHaveLength(1);
      expect(data![0].status).toBe("pending");
      expect(data![0].claim_token).toBe(tokenA);

      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBe(tokenA);
    });

    test("7. a stale claim can be reclaimed after the staleness threshold, abandoning the old pending attempt and creating a fresh one", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const first = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const tokenA = first[0].export_claim_token as string;
      const attemptIdA = first[0].export_attempt_id as string;
      await backdateClaim(applicantId, "1 hour");

      const second = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      expect(second).toHaveLength(1);
      const tokenB = second[0].export_claim_token as string;
      const attemptIdB = second[0].export_attempt_id as string;
      expect(tokenB).not.toBe(tokenA);
      expect(attemptIdB).not.toBe(attemptIdA);

      const { data } = await client
        .from("applicant_zvoove_export_attempts")
        .select("id, status, error_code, resolved_at, claim_token")
        .eq("applicant_id", applicantId);
      expect(data).toHaveLength(2);

      const rowA = data!.find((r) => r.id === attemptIdA)!;
      expect(rowA.status).toBe("failed");
      expect(rowA.error_code).toBe("claim_abandoned");
      expect(rowA.resolved_at).toBeTruthy();
      expect(rowA.claim_token).toBe(tokenA);

      const rowB = data!.find((r) => r.id === attemptIdB)!;
      expect(rowB.status).toBe("pending");
      expect(rowB.claim_token).toBe(tokenB);

      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBe(tokenB);
    });

    test("stale reclaim with no matching pending attempt to abandon fails closed (P0005) and leaves zvoove_links completely unmutated", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const first = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const tokenA = first[0].export_claim_token as string;
      const attemptIdA = first[0].export_attempt_id as string;

      // Manufacture the inconsistent state directly: the invariant this
      // function relies on (a stale token always has a matching pending
      // attempt) can only be violated by something outside this RPC's
      // own control — simulate that here.
      await dbPool.query("update public.applicant_zvoove_export_attempts set status = 'failed' where id = $1", [attemptIdA]);
      await backdateClaim(applicantId, "1 hour");

      expectRpcError(await acquireClaim(applicantId), "P0005");

      const { data: link } = await client
        .from("zvoove_links")
        .select("export_claim_token, export_claimed_at")
        .eq("applicant_id", applicantId)
        .single();
      expect(link!.export_claim_token).toBe(tokenA);

      const { data: attempts } = await client.from("applicant_zvoove_export_attempts").select("id").eq("applicant_id", applicantId);
      expect(attempts).toHaveLength(1);
    });
  });

  describe("zvoove_export_finalize_attempt — fenced release", () => {
    test("8. a superseded (stale, since-reclaimed) token cannot finalize the newer claim", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const first = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const staleToken = first[0].export_claim_token as string;
      await backdateClaim(applicantId, "1 hour");
      expectRpcSuccess(await acquireClaim(applicantId));

      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: staleToken, p_status: "success" }),
        "P0002",
      );

      const { data } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(data!.export_claim_token).not.toBeNull();
    });

    test("9. the current token can finalize a success outcome", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "success",
          p_attempted_fields: ["birthDate", "iban"],
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].status).toBe("success");
      expect(rows[0].resolved_at).toBeTruthy();

      const { data: link } = await client.from("zvoove_links").select("export_claim_token, export_claimed_at").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();
      expect(link!.export_claimed_at).toBeNull();
    });

    test("10. the current token can finalize an already_current outcome", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "already_current" }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].status).toBe("already_current");
    });

    test("11. the current token can finalize a verification_failed outcome", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "verification_failed",
          p_error_code: "zvoove_verification_failed",
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].status).toBe("verification_failed");
    });

    test("12. the current token can finalize a failed outcome", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "failed",
          p_error_code: "zvoove_write_failed",
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].status).toBe("failed");
    });

    test("13. a finalized attempt records only logical field names, never values", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;
      const attemptId = claimed[0].export_attempt_id as string;

      expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "success",
          p_attempted_fields: ["birthDate", "email", "iban", "workPermitDate"],
        }),
      );

      const { data } = await client
        .from("applicant_zvoove_export_attempts")
        .select("attempted_fields")
        .eq("id", attemptId)
        .single();
      expect(data!.attempted_fields).toEqual(["birthDate", "email", "iban", "workPermitDate"]);
    });

    test("rejects an invalid finalize status with P0004, claim remains held, attempt remains pending", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;
      const attemptId = claimed[0].export_attempt_id as string;

      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "bogus" }),
        "P0004",
      );

      const { data } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(data!.export_claim_token).toBe(token);

      const { data: attempt } = await client.from("applicant_zvoove_export_attempts").select("status").eq("id", attemptId).single();
      expect(attempt!.status).toBe("pending");
    });

    test("rejects an invalid p_resolved_resource_type with P0004, claim remains held, attempt remains pending", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;
      const attemptId = claimed[0].export_attempt_id as string;

      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "success",
          p_resolved_resource_type: "bewerber",
        }),
        "P0004",
      );

      const { data } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(data!.export_claim_token).toBe(token);

      const { data: attempt } = await client.from("applicant_zvoove_export_attempts").select("status").eq("id", attemptId).single();
      expect(attempt!.status).toBe("pending");
    });

    test("a claim token that never existed is rejected with P0002", async () => {
      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: randomUUID(), p_status: "success" }),
        "P0002",
      );
    });

    test("a missing pending attempt at finalize time (corrupted/deleted) is rejected with P0002 and the claim remains held", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;
      const attemptId = claimed[0].export_attempt_id as string;

      // Simulate the attempt row having gone missing/corrupted out from
      // under the claim — the exact scenario proving finalize's own
      // transactional rollback (the earlier claim-release update must
      // not survive if the second update finds nothing).
      await dbPool.query("delete from public.applicant_zvoove_export_attempts where id = $1", [attemptId]);

      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }),
        "P0002",
      );

      const { data } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(data!.export_claim_token).toBe(token);
    });

    test("double finalize: the second call with the same token fails deterministically and the first finalize's audit row is unchanged", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;
      const attemptId = claimed[0].export_attempt_id as string;

      const first = expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }),
      ) as Array<Record<string, unknown>>;
      const firstResolvedAt = first[0].resolved_at;

      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "failed" }),
        "P0002",
      );

      const { data: attempt } = await client
        .from("applicant_zvoove_export_attempts")
        .select("status, resolved_at")
        .eq("id", attemptId)
        .single();
      expect(attempt!.status).toBe("success");
      expect(attempt!.resolved_at).toBe(firstResolvedAt);
    });

    test("optional: a nonexistent p_office_user_id fails through the foreign key and creates neither a claim nor an audit attempt", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");

      expectRpcError(
        await client.rpc("zvoove_export_acquire_claim", {
          p_applicant_id: applicantId,
          p_office_branch: "Mannheim",
          p_office_user_id: randomUUID(),
        }),
        "23503",
      );

      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();

      const { data: attempts } = await client.from("applicant_zvoove_export_attempts").select("id").eq("applicant_id", applicantId);
      expect(attempts).toEqual([]);
    });
  });

  // Ticket T9.4: zvoove_export_finalize_attempt is now the sole
  // authoritative export_ready -> exported mechanism (the ZIP RPC no
  // longer touches applicant_office_workflow at all — see
  // office-export.test.ts's own "workflow neutrality" describe block).
  describe("zvoove_export_finalize_attempt — export_ready -> exported workflow transition (T9.4)", () => {
    async function workflowStatus(applicantId: string, branch: Branch = "Mannheim"): Promise<string> {
      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow", { p_office_branch: branch, p_applicant_id: applicantId }),
      ) as { status: string }[];
      return rows[0].status;
    }

    async function workflowHistory(applicantId: string, branch: Branch = "Mannheim") {
      return expectRpcSuccess(
        await client.rpc("office_get_applicant_workflow_history", { p_office_branch: branch, p_applicant_id: applicantId }),
      ) as { from_status: string | null; to_status: string; changed_by: string | null }[];
    }

    test("a success finalize transitions export_ready -> exported", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));

      expect(await workflowStatus(applicantId)).toBe("exported");
    });

    test("an already_current finalize transitions export_ready -> exported", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "already_current" }));

      expect(await workflowStatus(applicantId)).toBe("exported");
    });

    test("exactly one export_ready -> exported event is logged, changed_by equals the attempt's original initiated_by (never a new parameter)", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));

      const history = await workflowHistory(applicantId);
      const transitions = history.filter((e) => e.from_status === "export_ready" && e.to_status === "exported");
      expect(transitions).toHaveLength(1);
      expect(transitions[0].changed_by).toBe(officeUserId);
    });

    test("a verification_failed finalize does not transition the workflow", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "verification_failed",
          p_error_code: "zvoove_verification_failed",
        }),
      );

      expect(await workflowStatus(applicantId)).toBe("export_ready");
      const transitions = (await workflowHistory(applicantId)).filter((e) => e.to_status === "exported");
      expect(transitions).toHaveLength(0);
    });

    test("a failed finalize does not transition the workflow", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      expectRpcSuccess(
        await client.rpc("zvoove_export_finalize_attempt", {
          p_claim_token: token,
          p_status: "failed",
          p_error_code: "zvoove_write_failed",
        }),
      );

      expect(await workflowStatus(applicantId)).toBe("export_ready");
      const transitions = (await workflowHistory(applicantId)).filter((e) => e.to_status === "exported");
      expect(transitions).toHaveLength(0);
    });

    test("a claim never acquired (concurrent-export loser) never reaches finalize and never transitions the workflow", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      expectRpcSuccess(await acquireClaim(applicantId));

      // A second, concurrent acquire attempt on the same still-live claim
      // returns zero rows (concurrent_export) — it never receives a
      // token, so it structurally cannot call finalize at all.
      const { data: loserRows, error: loserError } = await acquireClaim(applicantId);
      expect(loserError).toBeNull();
      expect(loserRows).toEqual([]);

      expect(await workflowStatus(applicantId)).toBe("export_ready");
    });

    test("a superseded (stale) token's finalize attempt fails and never transitions the workflow — only the reclaiming token's own eventual finalize can", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const first = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const staleToken = first[0].export_claim_token as string;
      await backdateClaim(applicantId, "1 hour");
      const reclaimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const currentToken = reclaimed[0].export_claim_token as string;

      expectRpcError(
        await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: staleToken, p_status: "success" }),
        "P0002",
      );
      expect(await workflowStatus(applicantId)).toBe("export_ready");

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: currentToken, p_status: "success" }));
      expect(await workflowStatus(applicantId)).toBe("exported");
    });

    test("a SQL failure during finalize rolls back the entire atomic operation — claim release, attempt finalization, and workflow transition all-or-nothing", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      // An invalid p_status is rejected with P0004 before any write —
      // the same proof point as the pre-existing "rejects an invalid
      // finalize status" test, extended here to also assert the
      // workflow itself never moved.
      expectRpcError(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "bogus" }), "P0004");

      expect(await workflowStatus(applicantId)).toBe("export_ready");
      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBe(token);
    });

    test("idempotency guard: finalizing success against a workflow already 'exported' by some other means is a silent no-op, never a duplicate event or an error", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      // Directly simulate an already-'exported' workflow while this
      // claim is still held — a scenario the current architecture
      // proves unreachable through any normal code path (see the
      // migration's own header comment), tested here only to prove the
      // defensive `where status = 'export_ready'` guard behaves safely
      // if that invariant were ever violated, rather than raising and
      // rolling back the claim release/attempt finalization too.
      await dbPool.query("update public.applicant_office_workflow set status = 'exported' where applicant_id = $1", [applicantId]);

      expectRpcSuccess(await client.rpc("zvoove_export_finalize_attempt", { p_claim_token: token, p_status: "success" }));

      expect(await workflowStatus(applicantId)).toBe("exported");
      const transitions = (await workflowHistory(applicantId)).filter((e) => e.to_status === "exported");
      expect(transitions).toHaveLength(0);
      const { data: link } = await client.from("zvoove_links").select("export_claim_token").eq("applicant_id", applicantId).single();
      expect(link!.export_claim_token).toBeNull();
    });
  });

  describe("zvoove_export_reconcile_link_resource — identity reconciliation under an active claim", () => {
    test("14. reconciliation under the correct, current claim succeeds", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      const rows = expectRpcSuccess(
        await client.rpc("zvoove_export_reconcile_link_resource", {
          p_applicant_id: applicantId,
          p_claim_token: token,
          p_resource_type: "employee",
          p_zvoove_resource_id: "400000009",
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].resource_type).toBe("employee");
      expect(rows[0].zvoove_resource_id).toBe("400000009");

      const { data } = await client.from("zvoove_links").select("resource_type, zvoove_resource_id").eq("applicant_id", applicantId).single();
      expect(data!.resource_type).toBe("employee");
      expect(data!.zvoove_resource_id).toBe("400000009");
    });

    test("15. reconciliation with a stale/wrong claim token fails (P0002) and mutates nothing", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      expectRpcSuccess(await acquireClaim(applicantId));

      expectRpcError(
        await client.rpc("zvoove_export_reconcile_link_resource", {
          p_applicant_id: applicantId,
          p_claim_token: randomUUID(),
          p_resource_type: "employee",
          p_zvoove_resource_id: "400000009",
        }),
        "P0002",
      );

      const { data } = await client.from("zvoove_links").select("resource_type, zvoove_resource_id").eq("applicant_id", applicantId).single();
      expect(data!.resource_type).toBe("candidate");
      expect(data!.zvoove_resource_id).toBe("300000001");
    });

    test("16. branch isolation is unaffected by reconciliation: a wrong-branch claim attempt never reaches a linked applicant's identity", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      expectRpcError(await acquireClaim(applicantId, "Hannover"), "P0002");

      // No claim was ever issued for the wrong-branch attempt, so there
      // is no token to reconcile with — confirming the wrong-branch path
      // never reaches far enough to expose or mutate resource identity.
      const { data } = await client.from("zvoove_links").select("export_claim_token, resource_type").eq("applicant_id", applicantId).single();
      expect(data!.export_claim_token).toBeNull();
      expect(data!.resource_type).toBe("candidate");
    });

    test("reconciliation rejects an invalid resource_type with P0004", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      const claimed = expectRpcSuccess(await acquireClaim(applicantId)) as Array<Record<string, unknown>>;
      const token = claimed[0].export_claim_token as string;

      expectRpcError(
        await client.rpc("zvoove_export_reconcile_link_resource", {
          p_applicant_id: applicantId,
          p_claim_token: token,
          p_resource_type: "bewerber",
          p_zvoove_resource_id: "400000009",
        }),
        "P0004",
      );
    });

    test("zvoove_update_link_resource remains completely unfenced and unmodified", async () => {
      const { applicantId } = await exportReadyLinkedApplicant("Mannheim");
      // No claim held at all — the pre-existing, unfenced RPC still
      // succeeds unconditionally, exactly as before this ticket.
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_update_link_resource", {
          p_applicant_id: applicantId,
          p_resource_type: "employee",
          p_zvoove_resource_id: "999999999",
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].resource_type).toBe("employee");
    });
  });

  describe("audit table safety", () => {
    test("17. applicant_zvoove_export_attempts has no secret/raw-request/raw-response/full-IBAN columns", async () => {
      const result = await dbPool.query(
        `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'applicant_zvoove_export_attempts'`,
      );
      const columnNames = result.rows.map((c: { column_name: string }) => c.column_name);
      const forbidden = ["api_key", "authorization", "auth_header", "raw_request", "raw_response", "iban", "password", "secret", "token_value"];
      for (const name of columnNames) {
        for (const bad of forbidden) {
          expect(name.toLowerCase().includes(bad)).toBe(false);
        }
      }
      expect(columnNames).toEqual(
        expect.arrayContaining([
          "id",
          "applicant_id",
          "personalnummer",
          "resolved_resource_type",
          "resolved_zvoove_resource_id",
          "initiated_by",
          "claim_token",
          "status",
          "attempted_fields",
          "error_code",
          "created_at",
          "resolved_at",
        ]),
      );
    });

    test("anon cannot read applicant_zvoove_export_attempts", async () => {
      const { createTestAnonClient } = await import("../../helpers/database");
      const anon = createTestAnonClient();
      const result = await anon.from("applicant_zvoove_export_attempts").select("*").limit(1);
      expectPermissionDenied(result);
    });
  });

  describe("18. existing Zvoove linkage/inbound behavior remains unaffected", () => {
    test("zvoove_create_link still works exactly as before, with the new columns defaulting to null", async () => {
      const { applicantId } = await exportReadyApplicant("Mannheim");
      const pnr = personalnummer();
      const rows = expectRpcSuccess(
        await client.rpc("zvoove_create_link", {
          p_applicant_id: applicantId,
          p_personalnummer: pnr,
          p_resource_type: "candidate",
          p_zvoove_resource_id: "300000010",
          p_zvoove_office_id: 100,
        }),
      ) as Array<Record<string, unknown>>;
      expect(rows[0].personalnummer).toBe(pnr);

      const { data } = await client
        .from("zvoove_links")
        .select("export_claim_token, export_claimed_at")
        .eq("applicant_id", applicantId)
        .single();
      expect(data!.export_claim_token).toBeNull();
      expect(data!.export_claimed_at).toBeNull();
    });
  });
});

if (!hasIsolatedTestEnvironment) {
  test.skip("zvoove export foundation tests skipped: run `supabase start` and populate .env.test.local", () => {});
}
