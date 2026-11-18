import type { Pool } from "pg";

// Post-suite verification only (Ticket 5.12.5 section 15) — every
// individual spec already cleans up its own synthetic rows via the
// `tracker` fixture (tests/helpers/e2e/fixtures.ts). These queries are
// the independent, direct-SQL proof that nothing was missed, run once
// after the whole E2E suite finishes.

export type LeakReport = {
  applicants: number;
  orphanedProfiles: number;
  orphanedDocumentRequirements: number;
  orphanedDocuments: number;
  recoveryTokens: number;
  storageObjects: number;
  receiptStorageObjects: number;
  completionStorageObjects: number;
};

export async function countSyntheticLeaks(dbPool: Pool): Promise<LeakReport> {
  const [
    applicants,
    orphanedProfiles,
    orphanedDocumentRequirements,
    orphanedDocuments,
    recoveryTokens,
    storageObjects,
    receiptStorageObjects,
    completionStorageObjects,
  ] = await Promise.all([
      dbPool.query(
        `select count(*)::int as count from public.applicants where email like '%example.invalid%'`,
      ),
      dbPool.query(
        `select count(*)::int as count from public.applicant_profiles p
         where not exists (select 1 from public.applicants a where a.id = p.applicant_id)`,
      ),
      dbPool.query(
        `select count(*)::int as count from public.applicant_document_requirements r
         where not exists (select 1 from public.applicants a where a.id = r.applicant_id)`,
      ),
      dbPool.query(
        `select count(*)::int as count from public.applicant_documents d
         where not exists (select 1 from public.applicants a where a.id = d.applicant_id)`,
      ),
      dbPool.query(
        `select count(*)::int as count from public.applicant_recovery_tokens t
         where not exists (select 1 from public.applicants a where a.id = t.applicant_id)`,
      ),
      // Every object in this local-only bucket is, by definition,
      // synthetic test data — the local stack never receives real
      // applicant traffic — so any remaining count here is a leak.
      dbPool.query(
        `select count(*)::int as count from storage.objects where bucket_id = 'applicant-documents'`,
      ),
      // Einreichungsnachweis PDFs (EIN-02), same reasoning as above.
      dbPool.query(
        `select count(*)::int as count from storage.objects where bucket_id = 'submission-receipts'`,
      ),
      // Belehrungen completion PDFs (BEL-P3), same reasoning.
      dbPool.query(
        `select count(*)::int as count from storage.objects where bucket_id = 'belehrung-completion-documents'`,
      ),
    ]);

  return {
    applicants: applicants.rows[0].count,
    orphanedProfiles: orphanedProfiles.rows[0].count,
    orphanedDocumentRequirements: orphanedDocumentRequirements.rows[0].count,
    orphanedDocuments: orphanedDocuments.rows[0].count,
    recoveryTokens: recoveryTokens.rows[0].count,
    storageObjects: storageObjects.rows[0].count,
    receiptStorageObjects: receiptStorageObjects.rows[0].count,
    completionStorageObjects: completionStorageObjects.rows[0].count,
  };
}

export function hasAnyLeak(report: LeakReport): boolean {
  return Object.values(report).some((count) => count > 0);
}
