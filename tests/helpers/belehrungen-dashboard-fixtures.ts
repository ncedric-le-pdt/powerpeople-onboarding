import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";
import type { Branch } from "@/lib/data/branches";
import { createSyntheticApplicant, saveValidPersonalData } from "./applicant-fixtures";
import { expectRpcSuccess } from "./rpc";
import type { TestApplicantTracker } from "./test-data";

// Seeds Belehrungen dashboard states directly in the database (E2E runs in preview send mode, so no invitation
// can really be accepted through the UI). Fixture rows are written with triggers off so fake video and
// question-set references and the immutability guards do not interfere; cleanup mirrors that.

export type DashboardSeedState =
  /** Exported, nothing sent: awaiting the first accepted invitation. */
  | "exportiert"
  /** Provider accepted the invitation: cycle 'invited'. */
  | "accepted"
  /** Invitation failed: cycle stays 'pending'. */
  | "failed"
  /** Both trainings passed, zvoove still has a candidate: OSH records pending. */
  | "waiting"
  /** Both trainings passed, one OSH record needs manual reconciliation. */
  | "reconciliation";

async function withReplica<T>(dbPool: Pool, fn: (q: (sql: string, params?: unknown[]) => Promise<unknown>) => Promise<T>): Promise<T> {
  const conn = await dbPool.connect();
  try {
    await conn.query(`set session_replication_role = replica`);
    return await fn((sql, params) => conn.query(sql, params));
  } finally {
    await conn.query(`reset session_replication_role`);
    conn.release();
  }
}

export async function seedDashboardApplicant(
  serviceClient: SupabaseClient,
  dbPool: Pool,
  tracker: TestApplicantTracker,
  options: { branch: Branch; zvooveOfficeId: number; state: DashboardSeedState },
): Promise<{ applicantId: string; personalnummer: string }> {
  const { applicantId } = await createSyntheticApplicant(serviceClient);
  tracker.track(applicantId);
  expectRpcSuccess(await saveValidPersonalData(serviceClient, applicantId, { nationality: "Deutschland", branch: options.branch }));
  const personalnummer = `e2e-dash-${randomUUID().slice(0, 12)}`;
  await dbPool.query(
    `insert into public.zvoove_links (applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch)
     values ($1, $2, 'candidate', '300000001', $3, $4)`,
    [applicantId, personalnummer, options.zvooveOfficeId, options.branch],
  );
  await dbPool.query(
    `insert into public.applicant_zvoove_export_attempts
       (applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id, initiated_by, status, scope, resolved_at)
     values ($1, $2, 'candidate', '300000001', null, 'success', 'full', now())`,
    [applicantId, personalnummer],
  );

  const cycleId = randomUUID();
  if (options.state === "accepted" || options.state === "failed") {
    const accepted = options.state === "accepted";
    const invitationId = randomUUID();
    await withReplica(dbPool, async (q) => {
      await q(
        `insert into public.belehrung_cycles (id, applicant_id, cycle_number, origin, status, period_start)
         values ($1, $2, 1, 'initial', $3, '2026-11-18')`,
        [cycleId, applicantId, accepted ? "invited" : "pending"],
      );
      await q(
        `insert into public.belehrung_invitations (id, cycle_id, status, trigger, sent_at, error_code)
         values ($1, $2, $3, 'manual', $4, $5)`,
        [invitationId, cycleId, accepted ? "sent" : "failed", accepted ? new Date().toISOString() : null, accepted ? null : "MISSING_API_KEY_CONFIG"],
      );
      await q(
        `insert into public.belehrung_invitation_sends (invitation_id, kind, status, error_code, finalized_at)
         values ($1, 'initial', $2, $3, now())`,
        [invitationId, accepted ? "sent" : "failed", accepted ? null : "MISSING_API_KEY_CONFIG"],
      );
    });
  }

  if (options.state === "waiting" || options.state === "reconciliation") {
    const submissionId = randomUUID();
    await withReplica(dbPool, async (q) => {
      await q(
        `insert into public.belehrung_cycles
           (id, applicant_id, cycle_number, origin, status, period_start, folgebelehrung_completed_at,
            sicherheitsbelehrung_completed_at, submitted_at, next_renewal_due_on)
         values ($1, $2, 1, 'initial', 'submitted', '2026-11-18', now(), now(), now(), '2027-11-18')`,
        [cycleId, applicantId],
      );
      await q(
        `insert into public.belehrung_submissions
           (id, cycle_id, applicant_id, confirmation_text_version, confirmation_text,
            sicherheit_video_id, sicherheit_question_set_id, sicherheit_video_ended_at, sicherheit_passed_at, sicherheit_renewal_due_on,
            folgebelehrung_video_id, folgebelehrung_question_set_id, folgebelehrung_video_ended_at, folgebelehrung_passed_at, folgebelehrung_renewal_due_on)
         values ($1, $2, $3, 'v', 't', $4, $5, '2026-11-18T10:00:00Z', '2026-11-18T10:05:00Z', '2027-11-18',
                 $6, $7, '2026-11-19T10:00:00Z', '2026-11-19T10:05:00Z', '2027-11-19')`,
        [submissionId, cycleId, applicantId, randomUUID(), randomUUID(), randomUUID(), randomUUID()],
      );
      const reconciliation = options.state === "reconciliation";
      await q(
        `insert into public.belehrung_osh_exports
           (submission_id, applicant_id, training, valid_from, valid_to, status, last_error_code, attempts)
         values ($1, $2, 'sicherheit', '2026-11-18', '2027-11-18', $3, $4, $5),
                ($1, $2, 'folgebelehrung', '2026-11-19', '2027-11-19', 'pending', null, 0)`,
        [submissionId, applicantId, reconciliation ? "reconciliation_required" : "pending", reconciliation ? "duplicate_remote_records" : null, reconciliation ? 1 : 0],
      );
    });
  }
  return { applicantId, personalnummer };
}

/** Must run BEFORE tracker cleanup: the Belehrungen evidence tables reference the applicant with RESTRICT. */
export async function cleanupDashboardData(dbPool: Pool, applicantIds: string[]): Promise<void> {
  if (applicantIds.length === 0) return;
  await withReplica(dbPool, async (q) => {
    await q(`delete from public.belehrung_osh_exports where applicant_id = any($1::uuid[])`, [applicantIds]);
    await q(`delete from public.belehrung_submissions where applicant_id = any($1::uuid[])`, [applicantIds]);
    await q(`delete from public.belehrung_invitation_events where applicant_id = any($1::uuid[])`, [applicantIds]);
    await q(`delete from public.belehrung_invitation_emails where applicant_id = any($1::uuid[])`, [applicantIds]);
    await q(`delete from public.belehrung_cycles where applicant_id = any($1::uuid[])`, [applicantIds]);
  });
}
