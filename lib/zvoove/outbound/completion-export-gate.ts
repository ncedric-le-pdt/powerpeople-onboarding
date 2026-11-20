// The Belehrungsnachweis export (finalized completion PDF -> the candidate's PE Kontakt in zvoove) writes to
// zvoove, and a written file cannot be removed again (no DELETE endpoint, no idempotency key). One operations
// switch, OFF by default: ZVOOVE_COMPLETION_EXPORT_ENABLED=true in the environment. With it unset the job
// reads nothing from and sends nothing to zvoove (rows are still queued as 'pending' when a document is
// finalized, so nothing is lost); setting it back to anything else stops the export again without a deploy.
export function isCompletionExportEnabled(): boolean {
  return process.env.ZVOOVE_COMPLETION_EXPORT_ENABLED === "true";
}

/**
 * Optional explicit backfill: finalized documents generated on/after this ISO timestamp that have no export row
 * are queued by the recovery sweep. Without it only the last two days are swept (a safety net for a restart
 * between finalization and enqueue); older documents are never exported implicitly.
 */
export function completionExportSweepSince(now: number = Date.now()): Date {
  const raw = process.env.ZVOOVE_COMPLETION_EXPORT_BACKFILL_FROM;
  if (raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(now - 2 * 24 * 60 * 60 * 1000);
}
