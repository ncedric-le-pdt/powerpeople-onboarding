import "server-only";

// Ticket T11 — shared, resource-type-agnostic reconciliation for an
// ambiguous write (a Zvoove POST whose transport failed with `timeout` or
// `network_error` — see lib/zvoove/errors.ts's isAmbiguousZvooveError).
//
// FINAL, fail-closed rule (explicit correction over an earlier, rejected
// draft that treated "zero new files observed" as proof of failure): the
// Zvoove OpenAPI contract documents no read-after-write consistency
// guarantee for any file/Kontakt list endpoint. Absent that guarantee,
// observing zero new files is NOT proof the write never happened — it
// must never be downgraded to a safely-retryable `failed`. Every ambiguous
// outcome this function cannot positively confirm as a checksum-verified
// success ends at `reconciliation_required`, permanently, regardless of
// how many bounded re-lists were attempted.
//
// A remote file/Kontakt is identified by an opaque, resource-shape-
// specific key (a JSON-stringifiable value, e.g. `{contactId, contactDbId}`
// for both candidate Kontakt files and employee files, or a Kontakt's own
// `id` for Kontakt-creation reconciliation) — callers supply `keyOf` to
// turn one listed item into a stable, comparable string.

export type ReconciliationResult<TIdentity> =
  | { outcome: "success"; identity: TIdentity }
  | { outcome: "reconciliation_required" };

export type ReconcileAmbiguousWriteInput<TItem, TIdentity> = {
  /** Items observed immediately before the ambiguous write was attempted. */
  before: TItem[];
  /** Stable string key for one item — used to compute the before/after diff. */
  keyOf: (item: TItem) => string;
  /**
   * Re-lists the current remote state. Returns null when the list call
   * itself failed (network/timeout/anything else) — itself an ambiguous
   * outcome, never treated as "zero new files".
   */
  listCurrent: () => Promise<TItem[] | null>;
  /**
   * Downloads and checksum-verifies exactly one candidate new item.
   * Returns true (verified match), false (downloaded but did not match —
   * an anomaly, not a confirmation), or null (the content-read call
   * itself failed).
   */
  verify: (item: TItem) => Promise<boolean | null>;
  /** Extracts the durable identity to persist once `verify` confirms a match. */
  identityOf: (item: TItem) => TIdentity;
  /** Bounded read-only rechecks to absorb ordinary list-refresh lag when zero new items are observed. Never converts a persistent zero into `failed` — see this module's header. */
  maxRechecks?: number;
  delayMs?: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function reconcileAmbiguousWrite<TItem, TIdentity>(
  input: ReconcileAmbiguousWriteInput<TItem, TIdentity>,
): Promise<ReconciliationResult<TIdentity>> {
  const maxRechecks = input.maxRechecks ?? 3;
  const delayMs = input.delayMs ?? 2000;
  const beforeKeys = new Set(input.before.map(input.keyOf));

  for (let attempt = 0; attempt <= maxRechecks; attempt += 1) {
    if (attempt > 0) {
      await sleep(delayMs);
    }

    const current = await input.listCurrent();
    if (current === null) {
      // The re-list itself failed — genuinely ambiguous, per this
      // module's own rule E. No further recheck is attempted once the
      // read layer itself is failing; that is not the "ordinary lag"
      // case the bounded-recheck loop exists for.
      return { outcome: "reconciliation_required" };
    }

    const newItems = current.filter((item) => !beforeKeys.has(input.keyOf(item)));

    if (newItems.length > 1) {
      // Rule C: multiple new identifiers — genuinely ambiguous which one
      // (if any) is this write's own result.
      return { outcome: "reconciliation_required" };
    }

    if (newItems.length === 1) {
      const verified = await input.verify(newItems[0]);
      if (verified === true) {
        // Rule A.
        return { outcome: "success", identity: input.identityOf(newItems[0]) };
      }
      // Rule B (checksum mismatch) or a failed content-read — either way
      // this is not a confirmed success, and a mismatch is itself an
      // anomaly worth manual review, not a reason to keep polling.
      return { outcome: "reconciliation_required" };
    }

    // Zero new items this round. Per this module's own rule D, this is
    // NEVER treated as proof the write failed — only as a reason to
    // retry the (read-only) list call a bounded number of times, purely
    // to absorb ordinary list-refresh lag.
  }

  // Every bounded recheck still observed zero new items. Still not proof
  // of non-occurrence (rule D) — ends at reconciliation_required, never
  // `failed`, and never triggers an automatic second write.
  return { outcome: "reconciliation_required" };
}
