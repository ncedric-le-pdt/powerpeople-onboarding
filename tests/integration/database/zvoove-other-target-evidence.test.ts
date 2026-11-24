import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import { createTestDatabasePool, createTestServiceRoleClient } from "../../helpers/database";

const hasIsolatedTestEnvironment = process.env.TEST_ENVIRONMENT === "true";

// The function under test builds its own admin client from the application's environment; in this suite that must be
// the isolated test database.
const { holder } = vi.hoisted(() => ({ holder: { client: null as unknown } }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => holder.client }));

import { hasExportEvidenceOnAnotherTarget } from "@/lib/zvoove/outbound/document-export-rpc";

const SHA = "e".repeat(64);

describe.skipIf(!hasIsolatedTestEnvironment)("hasExportEvidenceOnAnotherTarget — against the real tables (PostgREST embed included)", () => {
  let client: SupabaseClient;
  let pool: Pool;
  const applicantIds: string[] = [];

  beforeAll(() => {
    client = createTestServiceRoleClient();
    holder.client = client;
    pool = createTestDatabasePool();
  });

  afterAll(async () => {
    if (applicantIds.length > 0) {
      await pool.query(
        `delete from public.applicant_zvoove_document_exports
         where applicant_document_id in (select id from public.applicant_documents where applicant_id = any($1::uuid[]))`,
        [applicantIds],
      );
      await pool.query(`delete from public.applicant_zvoove_export_attempts where applicant_id = any($1::uuid[])`, [applicantIds]);
      await pool.query(`delete from public.applicants where id = any($1::uuid[])`, [applicantIds]); // cascades documents
    }
    await pool.end();
  });

  async function applicant(): Promise<{ applicantId: string; documentId: string }> {
    const applicantId = randomUUID();
    const documentId = randomUUID();
    applicantIds.push(applicantId);
    await pool.query(`insert into public.applicants (id, email, phone, resume_token_hash) values ($1, $2, '+4900000', $3)`, [
      applicantId,
      `other-target-${applicantId}@example.test`,
      `hash-${applicantId}`,
    ]);
    await pool.query(
      `insert into public.applicant_documents (id, applicant_id, document_type, storage_path, original_filename, mime_type, file_size)
       values ($1, $2, 'infection_protection_instruction', $3, 'x.pdf', 'application/pdf', 1)`,
      [documentId, applicantId, `other-target/${documentId}`],
    );
    return { applicantId, documentId };
  }

  async function attempt(applicantId: string, type: string | null, id: string | null): Promise<string> {
    const attemptId = randomUUID();
    await pool.query(
      `insert into public.applicant_zvoove_export_attempts (id, applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, status, resolved_at)
       values ($1, $2, '100007205', $3, $4, 'success', now())`,
      [attemptId, applicantId, type, id],
    );
    return attemptId;
  }

  async function documentExport(attemptId: string, documentId: string, type: string, id: string, route: string, status = "success") {
    await pool.query(
      `insert into public.applicant_zvoove_document_exports (export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route, status, resolved_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())`,
      [attemptId, documentId, SHA, type, id, route, status],
    );
  }

  const EMPLOYEE = { resolvedResourceType: "employee" as const, resolvedResourceId: "100007205" };

  test("an applicant with no export history is not converted", async () => {
    const { applicantId } = await applicant();
    expect(await hasExportEvidenceOnAnotherTarget({ applicantId, ...EMPLOYEE })).toBe(false);
  });

  test("only employee-target history: false", async () => {
    const { applicantId, documentId } = await applicant();
    const a = await attempt(applicantId, "employee", "100007205");
    await documentExport(a, documentId, "employee", "100007205", "infection_protection_instruction");
    expect(await hasExportEvidenceOnAnotherTarget({ applicantId, ...EMPLOYEE })).toBe(false);
  });

  test("Milli's shape: candidate attempt and candidate document exports, then employee attempts: true", async () => {
    const { applicantId, documentId } = await applicant();
    const candidateAttempt = await attempt(applicantId, "candidate", "100007205");
    await documentExport(candidateAttempt, documentId, "candidate", "100007205", "GB");
    await attempt(applicantId, "employee", "100007205");
    expect(await hasExportEvidenceOnAnotherTarget({ applicantId, ...EMPLOYEE })).toBe(true);
  });

  test("a failed candidate-side document row alone is enough (the earlier export need not have succeeded)", async () => {
    const { applicantId, documentId } = await applicant();
    const a = await attempt(applicantId, null, null); // an attempt that never recorded its target
    await documentExport(a, documentId, "candidate", "100007205", "GB", "failed");
    expect(await hasExportEvidenceOnAnotherTarget({ applicantId, ...EMPLOYEE })).toBe(true);
  });

  test("a re-link to another employee record counts", async () => {
    const { applicantId } = await applicant();
    await attempt(applicantId, "employee", "100009999");
    expect(await hasExportEvidenceOnAnotherTarget({ applicantId, ...EMPLOYEE })).toBe(true);
  });

  test("another applicant's history never leaks in", async () => {
    const converted = await applicant();
    await attempt(converted.applicantId, "candidate", "100007205");
    const other = await applicant();
    await attempt(other.applicantId, "employee", "100007205");
    expect(await hasExportEvidenceOnAnotherTarget({ applicantId: other.applicantId, ...EMPLOYEE })).toBe(false);
  });
});
