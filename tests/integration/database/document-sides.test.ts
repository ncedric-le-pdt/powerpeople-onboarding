import { afterEach, beforeAll, describe, expect, test } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";
import { TestApplicantTracker } from "../../helpers/test-data";
import { createSyntheticApplicant, completeNonEuApplicantProfile } from "../../helpers/applicant-fixtures";
import { tinyPngFixture, uploadTinyFixture } from "../../helpers/storage";
import { expectRpcError, expectRpcSuccess } from "../../helpers/rpc";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

type Prepared = { document_id: string; storage_path: string };

describe.skipIf(!hasIsolatedTestEnvironment)("applicant_documents.side — front/back of permit documents", () => {
  let client: SupabaseClient;
  let dbPool: Pool;
  const tracker = new TestApplicantTracker();
  beforeAll(async () => {
    client = createTestServiceRoleClient();
    dbPool = createTestDatabasePool();
  });

  afterEach(async () => {
    await tracker.cleanup(client, dbPool);
  });

  async function nonEuApplicant(): Promise<{ applicantId: string; permitRequirementId: string; workRequirementId: string; belehrungRequirementId: string }> {
    const { applicantId } = await createSyntheticApplicant(client);
    tracker.track(applicantId);
    await completeNonEuApplicantProfile(client, applicantId);
    const { data } = await client.from("applicant_document_requirements").select("id, document_type").eq("applicant_id", applicantId);
    const idOf = (type: string) => data!.find((r) => r.document_type === type)!.id as string;
    return {
      applicantId,
      permitRequirementId: idOf("residence_permit"),
      workRequirementId: idOf("work_permit"),
      belehrungRequirementId: idOf("infection_protection_instruction"),
    };
  }

  function prepare(applicantId: string, requirementId: string, over: Record<string, unknown> = {}) {
    const fixture = tinyPngFixture();
    return client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirementId,
      p_original_filename: fixture.filename,
      p_mime_type: fixture.mimeType,
      p_file_size: fixture.fileSize,
      p_replaced_document_id: null,
      ...over,
    });
  }

  async function uploadAndConfirm(applicantId: string, requirementId: string, over: Record<string, unknown> = {}): Promise<string> {
    const prep = expectRpcSuccess(await prepare(applicantId, requirementId, over))[0] as Prepared;
    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);
    expectRpcSuccess(await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id }));
    return prep.document_id;
  }

  async function sideOf(documentId: string): Promise<string | null> {
    const { rows } = await dbPool.query<{ side: string | null }>("select side from public.applicant_documents where id = $1", [documentId]);
    return rows[0].side;
  }

  test("front and back are stored as two independent documents of the SAME requirement", async () => {
    const { applicantId, permitRequirementId } = await nonEuApplicant();

    const front = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });
    const back = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" });

    const { rows } = await dbPool.query<{ id: string; requirement_id: string; side: string; status: string; document_type: string }>(
      "select id, requirement_id, side, status, document_type from public.applicant_documents where applicant_id = $1 order by side",
      [applicantId],
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.id).sort()).toEqual([front, back].sort());
    expect(new Set(rows.map((r) => r.requirement_id))).toEqual(new Set([permitRequirementId]));
    expect(rows.map((r) => r.side).sort()).toEqual(["back", "front"]);
    expect(new Set(rows.map((r) => r.document_type))).toEqual(new Set(["residence_permit"]));
  });

  test("the same applies to the Arbeitserlaubnis", async () => {
    const { applicantId, workRequirementId } = await nonEuApplicant();

    await uploadAndConfirm(applicantId, workRequirementId, { p_side: "front" });
    await uploadAndConfirm(applicantId, workRequirementId, { p_side: "back" });

    const { rows } = await dbPool.query("select 1 from public.applicant_documents where requirement_id = $1 and side is not null", [workRequirementId]);
    expect(rows).toHaveLength(2);
  });

  test("a side can be used only once while its file is active; a third file is refused anyway", async () => {
    const { applicantId, permitRequirementId } = await nonEuApplicant();
    await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });

    expectRpcError(await prepare(applicantId, permitRequirementId, { p_side: "front" }), "P0003");

    await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" });
    expectRpcError(await prepare(applicantId, permitRequirementId, { p_side: "front" }), "P0003");
    expectRpcError(await prepare(applicantId, permitRequirementId), "P0003"); // max_files reached
  });

  test("two simultaneous uploads of the same side: exactly one succeeds", async () => {
    const { applicantId, permitRequirementId } = await nonEuApplicant();

    const results = await Promise.all([
      prepare(applicantId, permitRequirementId, { p_side: "front" }),
      prepare(applicantId, permitRequirementId, { p_side: "front" }),
    ]);

    const ok = results.filter((r) => !r.error);
    const failed = results.filter((r) => r.error);
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].error?.code).toBe("P0003");
    const { rows } = await dbPool.query("select 1 from public.applicant_documents where requirement_id = $1 and side = 'front'", [permitRequirementId]);
    expect(rows).toHaveLength(1);
  });

  test("an invalid side is rejected (P0004), and only the two permit types accept a side", async () => {
    const { applicantId, permitRequirementId, belehrungRequirementId } = await nonEuApplicant();

    expectRpcError(await prepare(applicantId, permitRequirementId, { p_side: "left" }), "P0004");
    expectRpcError(await prepare(applicantId, belehrungRequirementId, { p_side: "front" }), "P0004");
    const { rows } = await dbPool.query("select 1 from public.applicant_documents where applicant_id = $1", [applicantId]);
    expect(rows).toHaveLength(0);
  });

  test("the table itself refuses any value other than front/back", async () => {
    const { applicantId, permitRequirementId } = await nonEuApplicant();
    const documentId = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });

    await expect(dbPool.query("update public.applicant_documents set side = 'diagonal' where id = $1", [documentId])).rejects.toMatchObject({ code: "23514" });
  });

  describe("independent replacement", () => {
    test("replacing one side keeps its side, supersedes only that file, and leaves the other side untouched", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const front = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });
      const back = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" });

      const prep = expectRpcSuccess(await prepare(applicantId, permitRequirementId, { p_replaced_document_id: front }))[0] as Prepared;
      await uploadTinyFixture(client, prep.storage_path);
      tracker.trackStoragePath(prep.storage_path);
      expectRpcSuccess(
        await client.rpc("confirm_document_replacement", { p_applicant_id: applicantId, p_new_document_id: prep.document_id, p_replaced_document_id: front }),
      );

      expect(await sideOf(prep.document_id)).toBe("front");
      const { rows } = await dbPool.query<{ id: string; status: string }>("select id, status from public.applicant_documents where applicant_id = $1", [applicantId]);
      const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
      expect(status[front]).toBe("superseded");
      expect(status[back]).toBe("uploaded");
      expect(status[prep.document_id]).toBe("uploaded");
    });

    test("a replacement may not move a file to the other side", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const front = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });

      expectRpcError(await prepare(applicantId, permitRequirementId, { p_replaced_document_id: front, p_side: "back" }), "P0004");
    });

    test("an older file without a side can be given one by its replacement", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId); // no side: an older upload

      const prep = expectRpcSuccess(await prepare(applicantId, permitRequirementId, { p_replaced_document_id: legacy, p_side: "back" }))[0] as Prepared;

      expect(await sideOf(prep.document_id)).toBe("back");
      expect(await sideOf(legacy)).toBeNull();
    });
  });

  describe("existing documents are preserved", () => {
    test("uploads made without a side (older clients / existing rows) keep working exactly as before", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();

      const a = await uploadAndConfirm(applicantId, permitRequirementId);
      const b = await uploadAndConfirm(applicantId, permitRequirementId);

      expect(await sideOf(a)).toBeNull();
      expect(await sideOf(b)).toBeNull();
      expectRpcError(await prepare(applicantId, permitRequirementId), "P0003");
    });

    test("one older file leaves exactly one slot, which a side can use", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      await uploadAndConfirm(applicantId, permitRequirementId);

      const back = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" });

      expect(await sideOf(back)).toBe("back");
      expectRpcError(await prepare(applicantId, permitRequirementId, { p_side: "front" }), "P0003");
    });
  });

  describe("set_document_side — labeling an existing unlabeled file", () => {
    function setSide(applicantId: string, documentId: string, side: string) {
      return client.rpc("set_document_side", { p_applicant_id: applicantId, p_document_id: documentId, p_side: side });
    }

    async function snapshot(documentId: string) {
      const { rows } = await dbPool.query("select to_jsonb(d) - 'side' - 'updated_at' as j from public.applicant_documents d where d.id = $1", [documentId]);
      return rows[0].j;
    }

    test("labels the file; nothing else about it changes", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);
      const before = await snapshot(legacy);

      expect((await setSide(applicantId, legacy, "front")).error).toBeNull();

      expect(await sideOf(legacy)).toBe("front");
      expect(await snapshot(legacy)).toEqual(before); // status, storage path, size, timestamps ... all identical
    });

    test("two older files can be labeled front and back — and then no extra file fits (max_files is never exceeded)", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const a = await uploadAndConfirm(applicantId, permitRequirementId);
      const b = await uploadAndConfirm(applicantId, permitRequirementId);

      expect((await setSide(applicantId, a, "front")).error).toBeNull();
      expect((await setSide(applicantId, b, "back")).error).toBeNull();

      expect([await sideOf(a), await sideOf(b)]).toEqual(["front", "back"]);
      expectRpcError(await prepare(applicantId, permitRequirementId, { p_side: "front" }), "P0003");
      const { rows } = await dbPool.query("select 1 from public.applicant_documents where requirement_id = $1 and status in ('pending_upload','uploaded','verified')", [permitRequirementId]);
      expect(rows).toHaveLength(2);
    });

    test("an applicant holding one older file can still upload the missing side, but never a third file", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);
      expect((await setSide(applicantId, legacy, "front")).error).toBeNull();

      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" });

      expectRpcError(await prepare(applicantId, permitRequirementId, { p_side: "back" }), "P0003");
      expectRpcError(await prepare(applicantId, permitRequirementId), "P0003");
    });

    test("a side that is already taken is refused (P0003) and the file stays unlabeled", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);

      expectRpcError(await setSide(applicantId, legacy, "front") as never, "P0003");

      expect(await sideOf(legacy)).toBeNull();
    });

    test("a side, once set, is not changed here (P0003)", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const front = await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });

      expectRpcError(await setSide(applicantId, front, "back") as never, "P0003");

      expect(await sideOf(front)).toBe("front");
    });

    test("a file Office already verified can no longer be labeled by the applicant (P0003)", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);
      await dbPool.query("update public.applicant_documents set status = 'verified', verified_at = now() where id = $1", [legacy]);

      expectRpcError(await setSide(applicantId, legacy, "front") as never, "P0003");

      expect(await sideOf(legacy)).toBeNull();
    });

    test("a rejected file can be labeled", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);
      await dbPool.query("update public.applicant_documents set status = 'rejected', rejected_at = now(), rejection_reason = 'x' where id = $1", [legacy]);

      expect((await setSide(applicantId, legacy, "back")).error).toBeNull();

      expect(await sideOf(legacy)).toBe("back");
    });

    test("invalid side (P0004), a non-permit document (P0004), and another applicant's document (P0002) are refused", async () => {
      const { applicantId, permitRequirementId, belehrungRequirementId } = await nonEuApplicant();
      const other = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);
      const belehrung = await uploadAndConfirm(applicantId, belehrungRequirementId);

      expectRpcError(await setSide(applicantId, legacy, "left") as never, "P0004");
      expectRpcError(await setSide(applicantId, belehrung, "front") as never, "P0004");
      expectRpcError(await setSide(other.applicantId, legacy, "front") as never, "P0002");
      expect(await sideOf(legacy)).toBeNull();
    });

    test("not allowed once the applicant has submitted, unless Office opened a request for that document", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const legacy = await uploadAndConfirm(applicantId, permitRequirementId);
      await dbPool.query("update public.applicants set status = 'submitted' where id = $1", [applicantId]);

      expectRpcError(await setSide(applicantId, legacy, "front") as never, "P0003");

      expect(await sideOf(legacy)).toBeNull();
    });

    test("two simultaneous labelings of the same side: exactly one succeeds", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const a = await uploadAndConfirm(applicantId, permitRequirementId);
      const b = await uploadAndConfirm(applicantId, permitRequirementId);

      const results = await Promise.all([setSide(applicantId, a, "front"), setSide(applicantId, b, "front")]);

      expect(results.filter((r) => !r.error)).toHaveLength(1);
      expect(results.filter((r) => r.error)[0].error?.code).toBe("P0003");
      const { rows } = await dbPool.query("select 1 from public.applicant_documents where requirement_id = $1 and side = 'front'", [permitRequirementId]);
      expect(rows).toHaveLength(1);
    });

    test("the function is service_role only", async () => {
      const { rows } = await dbPool.query<{ anon: boolean; authenticated: boolean; service_role: boolean }>(
        `select has_function_privilege('anon', 'public.set_document_side(uuid, uuid, text)', 'execute') as anon,
                has_function_privilege('authenticated', 'public.set_document_side(uuid, uuid, text)', 'execute') as authenticated,
                has_function_privilege('service_role', 'public.set_document_side(uuid, uuid, text)', 'execute') as service_role`,
      );
      expect(rows[0]).toEqual({ anon: false, authenticated: false, service_role: true });
    });
  });

  describe("completion is unchanged", () => {
    test("uploading one or both sides does not change the required-document completion figures", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      const completion = async () => (expectRpcSuccess(await client.rpc("get_document_completion", { p_applicant_id: applicantId })) as Record<string, unknown>[])[0];
      const before = await completion();

      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });
      const afterOne = await completion();
      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" });
      const afterBoth = await completion();

      expect(afterOne).toEqual(before);
      expect(afterBoth).toEqual(before);
    });
  });

  describe("Office sees the side", () => {
    test("office_get_applicant_documents returns each document's side: front before back, an older file without a side last", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "back" }); // uploaded first on purpose
      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });

      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_documents", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      ) as { requirement_id: string; side: string | null; document_id: string | null }[];
      const permitRows = rows.filter((r) => r.requirement_id === permitRequirementId);

      expect(permitRows.map((r) => r.side)).toEqual(["front", "back"]);
      // Requirements without a document still appear, with side null.
      expect(rows.some((r) => r.requirement_id !== permitRequirementId && r.document_id === null && r.side === null)).toBe(true);
    });

    test("an older file without a side is listed after the labeled ones", async () => {
      const { applicantId, permitRequirementId } = await nonEuApplicant();
      await uploadAndConfirm(applicantId, permitRequirementId); // older, no side
      await uploadAndConfirm(applicantId, permitRequirementId, { p_side: "front" });

      const rows = expectRpcSuccess(
        await client.rpc("office_get_applicant_documents", { p_applicant_id: applicantId, p_office_branch: "Mannheim" }),
      ) as { requirement_id: string; side: string | null }[];

      expect(rows.filter((r) => r.requirement_id === permitRequirementId).map((r) => r.side)).toEqual(["front", null]);
    });

    test("branch scoping is unchanged: another branch's Office is refused", async () => {
      const { applicantId } = await nonEuApplicant();

      expectRpcError(await client.rpc("office_get_applicant_documents", { p_applicant_id: applicantId, p_office_branch: "Berlin" }), "P0002");
    });
  });
});
