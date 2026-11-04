/**
 * UX mirror of the database's waiting period for "Datei fehlt in zvoove":
 * zvoove_resolve_document_export_by_evidence refuses an absence attestation
 * while the uncertain write is younger than 10 minutes (P0006). The database
 * stays authoritative; this only lets the UI explain the wait and enable the
 * action on time. Keep the value in step with the migration's interval.
 */
export const ATTESTATION_MIN_AGE_MS = 10 * 60 * 1000;

/** Uncertain-transfer timestamps for one applicant, plus the server clock they were read against. */
export type UncertainTransferTimes = {
  /** ISO time on the server when the page was rendered; lets the browser correct its own clock skew. */
  serverNow: string;
  /** document id -> when its uncertain transfer was recorded (latest uncertain upload covering it) */
  documents: Record<string, string>;
  /** when the Einreichungsnachweis' uncertain transfer was recorded */
  receipt: string | null;
};

export type AttestationWindow = {
  /** The earliest moment the database accepts the attestation. */
  unlocksAt: Date;
  /** Milliseconds still to wait at `nowMs`; 0 once the window has passed. */
  remainingMs: number;
};

/** Null when the timestamp is missing or unparseable (then the UI does not gate; the database decides). */
export function getAttestationWindow(uncertainSince: string | null | undefined, nowMs: number): AttestationWindow | null {
  if (!uncertainSince) return null;
  const since = new Date(uncertainSince).getTime();
  if (Number.isNaN(since)) return null;
  const unlocksAtMs = since + ATTESTATION_MIN_AGE_MS;
  // The database refuses only while created_at > now() - 10 min, so exactly 10 minutes is allowed.
  return { unlocksAt: new Date(unlocksAtMs), remainingMs: Math.max(0, unlocksAtMs - nowMs) };
}

/** "7 Min. 05 Sek." / "42 Sek." for a positive remaining time, rounded up to whole seconds. */
export function formatRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes} Min. ${String(seconds).padStart(2, "0")} Sek.` : `${seconds} Sek.`;
}
