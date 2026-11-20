import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";

// example.invalid is IANA-reserved specifically for this purpose (RFC
// 2606) — guaranteed to never route real mail, and immediately
// recognizable as synthetic in any log or database row.
const SYNTHETIC_EMAIL_DOMAIN = "example.invalid";

const DOCUMENTS_BUCKET = "applicant-documents";
const RECEIPTS_BUCKET = "submission-receipts";
const COMPLETION_BUCKET = "belehrung-completion-documents";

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
const DEADLOCK_DETECTED = "40P01";
const MAX_DELETE_ATTEMPTS = 3;

/**
 * The applicant delete cascades applicants -> applicant_recovery_tokens
 * (and other child rows), i.e. parent first. Application transactions
 * can lock in the opposite order — consume_applicant_recovery_token
 * updates the token row and then the applicant row. When a test ends
 * (or fails) while such a server request is still running, Postgres
 * resolves the lock cycle by aborting one side, and when that is this
 * delete the applicant used to be left behind (seen in CI as
 * "deadlock detected" followed by the global leak check failing).
 *
 * Only the deadlock victim case is retried: the aborted delete changed
 * nothing, and once the competing transaction has finished the same
 * statement succeeds. Any other error — or a deadlock on every attempt
 * — is still thrown, so a genuinely broken cleanup keeps failing loudly.
 */
async function deleteApplicantsRetryingDeadlocks(dbPool: Pool, applicantIds: string[]): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await dbPool.query("delete from public.applicants where id = any($1::uuid[])", [applicantIds]);
      return;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== DEADLOCK_DETECTED || attempt >= MAX_DELETE_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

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
   * Read-only snapshot of every applicant id tracked so far. Added for
   * the E2E suite (Ticket 5.12.5): browser-driven tests upload real
   * documents through the actual UI, which by design never reveals a
   * document's storage_path to the client (see document-service.ts) —
   * so there is no way for a spec to `trackStoragePath()` a file it
   * uploaded itself. The E2E fixture instead looks up storage_path for
   * every tracked applicant directly from the database immediately
   * before cleanup runs (a privileged, test-only read), which needs
   * this accessor to know which applicant ids to look up.
   */
  getTrackedApplicantIds(): string[] {
    return Array.from(this.applicantIds);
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
      // The Einreichungsnachweis (EIN-02) is generated automatically after a real submission. Export
      // evidence naming a receipt is durable (the receipt foreign key is RESTRICT, like documents'), so
      // it goes before the applicant; the private PDF objects are removed AFTER the applicant, by
      // listing the applicant's folder: a generation that finishes concurrently either finalized
      // before (listed here) or fails to finalize once the row is gone and removes its own object.
      try {
        await dbPool.query(
          `delete from public.applicant_zvoove_document_exports
            where submission_receipt_id in (select id from public.submission_receipts where applicant_id = any($1::uuid[]))`,
          [Array.from(this.applicantIds)],
        );
      } catch (error) {
        errors.push(error);
      }
      const trackedIds = Array.from(this.applicantIds);
      // BEL-P3: a Belehrungen completion document is immutable evidence (its applicant foreign key is
      // RESTRICT, and the guard refuses deletes). Test fixtures only: remove it with triggers off.
      try {
        const conn = await dbPool.connect();
        try {
          await conn.query("set session_replication_role = replica");
          await conn.query("delete from public.belehrung_completion_exports where applicant_id = any($1::uuid[])", [trackedIds]);
          await conn.query("delete from public.belehrung_completion_documents where applicant_id = any($1::uuid[])", [trackedIds]);
        } finally {
          await conn.query("reset session_replication_role");
          conn.release();
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        await deleteApplicantsRetryingDeadlocks(dbPool, Array.from(this.applicantIds));
      } catch (error) {
        errors.push(error);
      }
      this.applicantIds.clear();

      for (const applicantId of trackedIds) {
        for (const bucket of [RECEIPTS_BUCKET, COMPLETION_BUCKET]) {
          try {
            const folder = storageClient.storage.from(bucket);
            const { data: objects, error: listError } = await folder.list(applicantId);
            if (listError) {
              errors.push(listError);
            } else if (objects && objects.length > 0) {
              const { error } = await folder.remove(objects.map((object) => `${applicantId}/${object.name}`));
              if (error) errors.push(error);
            }
          } catch (error) {
            errors.push(error);
          }
        }
      }
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to clean up synthetic test data");
    }
  }
}
