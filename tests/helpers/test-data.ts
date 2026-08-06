import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";

// example.invalid is IANA-reserved specifically for this purpose (RFC
// 2606) — guaranteed to never route real mail, and immediately
// recognizable as synthetic in any log or database row.
const SYNTHETIC_EMAIL_DOMAIN = "example.invalid";

const DOCUMENTS_BUCKET = "applicant-documents";

/**
 * Generates a unique synthetic applicant email under example.invalid,
 * timestamp+random-suffixed so parallel test runs never collide.
 */
export function generateSyntheticApplicantEmail(): string {
  return `test-${Date.now()}-${randomUUID()}@${SYNTHETIC_EMAIL_DOMAIN}`;
}

/**
 * Tracks every synthetic applicant (and any Storage object) a test
 * creates, and deletes exactly those rows/objects — nothing else.
 * There is deliberately no "delete by email pattern" or "delete
 * everything under example.invalid" fallback: cleanup only ever
 * touches ids this tracker was explicitly told about, so a bug
 * elsewhere can never cause it to sweep up real data.
 *
 * Deleting from `applicants` cascades to applicant_profiles,
 * applicant_document_requirements, applicant_documents, and
 * applicant_recovery_tokens per their existing FK constraints — see
 * supabase/migrations/20260728113200 (applicants), 20260803131152
 * (documents), and 20260804130000 (recovery tokens).
 *
 * The delete itself goes through a direct Postgres connection
 * (Pool), not the service-role Supabase client — confirmed against
 * the live local grants that service_role has REFERENCES+SELECT only
 * on `applicants`, never DELETE (all application-facing mutation goes
 * through the SECURITY DEFINER RPCs, which run as their owner
 * regardless of the caller's own grants; there is no "delete an
 * applicant" RPC because the application itself never needs one).
 * Storage removal still uses the service-role client, since
 * service_role does bypass RLS for storage.objects.
 */
export class TestApplicantTracker {
  private readonly applicantIds = new Set<string>();
  private readonly storagePaths = new Set<string>();

  track(applicantId: string): void {
    this.applicantIds.add(applicantId);
  }

  trackStoragePath(path: string): void {
    this.storagePaths.add(path);
  }

  /**
   * Cleanup failures are thrown (as an AggregateError), never
   * swallowed — a broken cleanup must fail the test run loudly, not
   * silently leak synthetic rows.
   */
  async cleanup(storageClient: SupabaseClient, dbPool: Pool): Promise<void> {
    const errors: unknown[] = [];

    if (this.storagePaths.size > 0) {
      const { error } = await storageClient.storage
        .from(DOCUMENTS_BUCKET)
        .remove(Array.from(this.storagePaths));
      if (error) errors.push(error);
      this.storagePaths.clear();
    }

    if (this.applicantIds.size > 0) {
      try {
        await dbPool.query('delete from public.applicants where id = any($1::uuid[])', [
          Array.from(this.applicantIds),
        ]);
      } catch (error) {
        errors.push(error);
      }
      this.applicantIds.clear();
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to clean up synthetic test data");
    }
  }
}
