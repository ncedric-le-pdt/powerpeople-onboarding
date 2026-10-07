import type { Pool } from "pg";

/**
 * TEST ONLY. Inserts a Zvoove inbound row that is already 'discovered' —
 * the state the continuity-aware discovery leaves a FRESH candidate in — and
 * returns its id.
 *
 * Fixtures that exercise the downstream pipeline (claim, import, invitation,
 * Office views) start from a pipeline-ready row. They must not use the
 * legacy discover RPCs for this: since the discovery-safety migration those
 * record a new candidate as awaiting_release ('legacy_path'), precisely so
 * that nothing outside zvoove_discovery_record_candidate can create a row
 * that flows automatically. The staging behavior itself is tested in the
 * discovery-safety suite.
 */
export async function insertPipelineReadyInboundRow(pool: Pool, resourceId: string, zvooveOfficeId = 100): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, zvoove_office_id) values ($1, 'discovered', $2) returning id",
    [resourceId, zvooveOfficeId],
  );
  return rows[0].id;
}
