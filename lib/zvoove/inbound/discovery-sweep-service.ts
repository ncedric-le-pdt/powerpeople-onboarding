import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveCandidateList } from "../candidate-list-service";
import { processZvooveInboundCandidate } from "./processing-service";
import type { ZvooveErrorCode } from "../errors";

// Statuses this sweep never touches again. "imported" is settled. The
// blocked statuses wait for a manual, out-of-band fix (never auto-retried by
// design elsewhere in this codebase — see zvoove_inbound_requeue_blocked's
// own header). "awaiting_release" waits for an Office decision and
// "dismissed" is a terminal Office decision — neither may ever flow
// automatically. A row in any of these is skipped with zero further
// Zvoove/DB calls.
const TERMINAL_OR_ADMIN_BLOCKED_STATUSES = new Set([
  "imported",
  "office_unmapped",
  "personalnummer_unresolved",
  "candidate_data_incomplete",
  "candidate_not_found",
  "awaiting_release",
  "dismissed",
]);

// Pre-import rows that are safe to retry independently of the Zvoove list
// window: by construction they were either recorded by this continuity-aware
// discovery while it was healthy, explicitly released by Office, or
// deliberately injected by an operator (zvoove_inbound_admin_discover_candidate
// — an explicit human act, which the retired processing pass used to pick up).
// A continuity gap demotes every other such row to awaiting_release before
// this runs — see zvoove_discovery_begin_sweep. Rows from any other origin
// (the retired changelog path) are deliberately NOT swept up here: they are
// only ever retried while the list still reaches them. This is the safe
// replacement for the retry pass the retired changelog cycle used to provide.
const DB_WIDE_RETRY_STATUSES = ["discovered", "processing_failed", "import_failed"];
const DB_WIDE_RETRY_ORIGIN_FILTER =
  "discovery_source.in.(candidate_list,administrative),released_at.not.is.null";

// Defensive bound on how many candidates a single sweep will actually
// process (claim/import/invite), independent of how many the list call
// itself returns.
const MAX_CANDIDATES_PER_SWEEP = 50;

// Recording a candidate (a single cheap insert, no Zvoove call) is bounded
// separately and much higher: after a long gap the list can legitimately
// contain many unknown candidates, all of which must be staged. Beyond this
// the sweep is deliberately NOT reported successful so the watermark never
// advances past candidates that were not recorded.
const MAX_RECORDS_PER_SWEEP = 500;

// Never look further back than this when catching up after a gap.
const MAX_LOOKBACK_DAYS = 30;

// PostgREST `in` filters travel in the URL; keep each lookup small.
const KNOWN_LOOKUP_CHUNK_SIZE = 200;

export type DiscoveryContinuity = "healthy" | "gap" | "bootstrap";

export type PrerequisiteStage =
  | "office_lookup"
  | "known_candidates_lookup"
  | "sweep_begin"
  | "sweep_complete";

// Discriminated on `outcome` so a genuine "we successfully performed
// discovery, and there happen to be zero relevant candidates today" cycle
// (outcome: "completed", zero counts) is never indistinguishable from a
// sweep that could not reliably perform discovery at all.
//
//   - "list_failed": the Zvoove candidate-list call itself failed. `reason`
//     carries the underlying ZvooveError code straight through.
//   - "prerequisite_failed": a DB step this sweep depends on failed. `reason`
//     is a raw Postgres/Supabase error code (or "UNKNOWN"), never a
//     ZvooveErrorCode.
//
// "completed" does NOT by itself mean the continuity watermark advanced:
// `continuityAdvanced` says whether the sweep was recorded as successful
// (every listed unknown candidate durably recorded). A per-candidate
// processing failure is an ordinary business outcome inside `outcomes` and
// never prevents the watermark from advancing — the candidate is already
// durably recorded.
export type DiscoverySweepSummary =
  | {
      outcome: "completed";
      continuity: DiscoveryContinuity;
      continuityAdvanced: boolean;
      listedCount: number;
      eligibleCount: number;
      stagedCount: number;
      processedCount: number;
      outcomes: Record<string, number>;
    }
  | { outcome: "list_failed"; reason: ZvooveErrorCode }
  | { outcome: "prerequisite_failed"; stage: PrerequisiteStage; reason: string };

// en-CA is the one built-in Intl locale that formats as YYYY-MM-DD
// directly — used purely as a formatting shortcut, not a locale choice
// with any other significance.
const BERLIN_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Returns the previous calendar day in the PowerPeople business
 * timezone (Europe/Berlin), as a bare YYYY-MM-DD date string — the
 * finest precision GET /v1/candidates' CreatedAfter parameter documents
 * (format: date, no time component). Deliberately Berlin, not UTC: a
 * candidate transferred at, say, 2026-09-24T23:30 UTC is already
 * 2026-09-25 local time in the Office.
 *
 * "Previous day" rather than "today" is itself a deliberate overlap: it
 * guarantees a candidate transferred a few minutes after Berlin
 * midnight is still covered, without needing to know CreatedAfter's
 * exact inclusivity semantics (undocumented) — idempotent re-discovery
 * against already-known resource ids makes the wider window free.
 */
export function previousBerlinCalendarDay(now: Date = new Date()): string {
  return berlinDayOffset(now, -1);
}

function berlinDayOffset(at: Date, days: number): string {
  const [year, month, day] = BERLIN_DATE_FORMATTER.format(at).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/**
 * The CreatedAfter date for a sweep.
 *
 * Healthy or bootstrap: the ordinary "yesterday (Berlin)" window.
 * After a gap the window reaches back to the day before the last
 * successful sweep started, so candidates created while discovery was
 * offline are still LISTED — and therefore staged for Office review
 * rather than silently never seen. Capped at MAX_LOOKBACK_DAYS and never
 * narrower than the ordinary window.
 */
export function discoveryCreatedAfter(
  continuity: DiscoveryContinuity,
  previousSuccessfulSweepStartedAt: string | null,
  now: Date = new Date(),
): string {
  const ordinary = previousBerlinCalendarDay(now);
  if (continuity !== "gap" || !previousSuccessfulSweepStartedAt) {
    return ordinary;
  }

  const previous = new Date(previousSuccessfulSweepStartedAt);
  if (Number.isNaN(previous.getTime())) {
    return ordinary;
  }

  const catchUp = berlinDayOffset(previous, -1);
  const floor = berlinDayOffset(now, -MAX_LOOKBACK_DAYS);
  const candidateDate = catchUp < floor ? floor : catchUp;
  return candidateDate < ordinary ? candidateDate : ordinary;
}

// A DB error looking up office mappings (ok: false) is a prerequisite
// failure — distinct from a successful lookup that legitimately finds
// zero mapped offices (ok: true, officeIds: []), a normal,
// not-yet-onboarded-any-office state.
type OfficeIdsLookupResult = { ok: true; officeIds: number[] } | { ok: false; reason: string };

async function getMappedOfficeIds(supabase: ReturnType<typeof createAdminClient>): Promise<OfficeIdsLookupResult> {
  const { data, error } = await supabase.from("zvoove_office_branches").select("zvoove_office_id");
  if (error) {
    console.error("zvoove_discovery_office_lookup_failed", { code: error.code ?? "UNKNOWN" });
    return { ok: false, reason: error.code ?? "UNKNOWN" };
  }
  return {
    ok: true,
    officeIds: (data as { zvoove_office_id: number }[] | null)?.map((row) => row.zvoove_office_id) ?? [],
  };
}

type BegunSweep = {
  sweepId: string;
  continuity: DiscoveryContinuity;
  previousSuccessfulSweepStartedAt: string | null;
};

function parseBegunSweep(data: unknown): BegunSweep | null {
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || typeof row !== "object") {
    return null;
  }
  const { sweep_id, sweep_continuity, previous_successful_sweep_started_at } = row as Record<string, unknown>;
  if (
    typeof sweep_id !== "string" ||
    (sweep_continuity !== "healthy" && sweep_continuity !== "gap" && sweep_continuity !== "bootstrap")
  ) {
    return null;
  }
  return {
    sweepId: sweep_id,
    continuity: sweep_continuity,
    previousSuccessfulSweepStartedAt:
      typeof previous_successful_sweep_started_at === "string" ? previous_successful_sweep_started_at : null,
  };
}

type SweepCompletion = {
  succeeded: boolean;
  failureCode?: string;
  listedCount?: number;
  discoveredCount?: number;
  stagedCount?: number;
};

// Fixed vocabulary only: the failure code is persisted, so it must never be
// free text from a provider. Anything unexpected collapses to "unknown".
function safeFailureCode(code: string): string {
  return /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown";
}

/**
 * Records the sweep's outcome. Returns false when the RPC itself failed —
 * the watermark then simply does not advance, which is always the safe
 * direction. Never throws.
 */
async function completeSweep(
  supabase: ReturnType<typeof createAdminClient>,
  sweepId: string,
  completion: SweepCompletion,
): Promise<boolean> {
  const { error } = await supabase.rpc("zvoove_discovery_complete_sweep", {
    p_sweep_id: sweepId,
    p_succeeded: completion.succeeded,
    p_failure_code: completion.succeeded ? null : safeFailureCode(completion.failureCode ?? "unknown"),
    p_listed_count: completion.listedCount ?? null,
    p_discovered_count: completion.discoveredCount ?? null,
    p_staged_count: completion.stagedCount ?? null,
  });

  if (error) {
    console.error("zvoove_discovery_complete_sweep_failed", { code: error.code ?? "UNKNOWN" });
    return false;
  }
  return true;
}

type KnownRow = { id: string; zvoove_resource_id: string; status: string };

/**
 * One fast-discovery tick.
 *
 * Continuity first: zvoove_discovery_begin_sweep decides, in the database
 * and under a row lock, whether the previous sweep succeeded recently
 * enough (healthy), never did (bootstrap), or not recently (gap). That
 * decision is stored on the sweep and applied to every candidate this tick
 * records:
 *   - healthy:  an unknown candidate becomes 'discovered' and flows through
 *               the existing import + invitation pipeline automatically;
 *   - otherwise: it becomes 'awaiting_release' and nothing is imported or
 *               invited until Office releases it.
 *
 * The continuity watermark advances only when the list call, both lookups
 * and the recording of EVERY unknown listed candidate succeeded. Any
 * Zvoove or database failure leaves it untouched, so a later sweep after
 * the failure is judged against the last sweep that really succeeded.
 *
 * No-change cycles stay lightweight: with zero unknown and zero retryable
 * candidates this makes one begin RPC, one Zvoove list call, one indexed
 * SELECT, one DB-wide retry SELECT and one complete RPC — no candidate
 * detail GET, no import, no invitation work.
 *
 * Every processed candidate goes through processZvooveInboundCandidate with
 * personalnummerSource explicitly "candidate_id". This sweep never touches
 * the retired changelog's checkpoint or lease.
 */
export async function runZvooveCandidateListDiscoverySweep(): Promise<DiscoverySweepSummary> {
  const supabase = createAdminClient();

  const officeLookup = await getMappedOfficeIds(supabase);
  if (!officeLookup.ok) {
    return { outcome: "prerequisite_failed", stage: "office_lookup", reason: officeLookup.reason };
  }

  const officeIds = officeLookup.officeIds;
  if (officeIds.length === 0) {
    // Nothing is mapped, so nothing was observed: deliberately no sweep is
    // begun or completed, and the watermark does not move. When an office
    // is mapped later, the first sweep is therefore judged a gap/bootstrap
    // and stages what it finds.
    return {
      outcome: "completed",
      continuity: "bootstrap",
      continuityAdvanced: false,
      listedCount: 0,
      eligibleCount: 0,
      stagedCount: 0,
      processedCount: 0,
      outcomes: {},
    };
  }

  const { data: beginData, error: beginError } = await supabase.rpc("zvoove_discovery_begin_sweep");
  if (beginError) {
    console.error("zvoove_discovery_begin_sweep_failed", { code: beginError.code ?? "UNKNOWN" });
    return { outcome: "prerequisite_failed", stage: "sweep_begin", reason: beginError.code ?? "UNKNOWN" };
  }

  const sweep = parseBegunSweep(beginData);
  if (!sweep) {
    console.error("zvoove_discovery_begin_sweep_unexpected_shape", {});
    return { outcome: "prerequisite_failed", stage: "sweep_begin", reason: "UNEXPECTED_RESPONSE_SHAPE" };
  }

  try {
    return await runSweepBody(supabase, sweep, officeIds);
  } catch (err) {
    // Never leave a sweep "running" and never advance the watermark on an
    // unexpected exception; the orchestrator's own runStage reports it.
    await completeSweep(supabase, sweep.sweepId, { succeeded: false, failureCode: "unexpected_error" });
    throw err;
  }
}

async function runSweepBody(
  supabase: ReturnType<typeof createAdminClient>,
  sweep: BegunSweep,
  officeIds: number[],
): Promise<DiscoverySweepSummary> {
  const listResult = await getZvooveCandidateList({
    officeIds,
    statuses: ["Applicant"],
    createdAfter: discoveryCreatedAfter(sweep.continuity, sweep.previousSuccessfulSweepStartedAt),
  });

  if (!listResult.success) {
    console.error("zvoove_discovery_list_failed", { code: listResult.error.code });
    await completeSweep(supabase, sweep.sweepId, { succeeded: false, failureCode: listResult.error.code });
    return { outcome: "list_failed", reason: listResult.error.code };
  }

  const listed = listResult.candidates;
  const listedIds = [...new Set(listed.map((c) => String(c.candidateId)))];

  const knownById = new Map<string, KnownRow>();
  for (let i = 0; i < listedIds.length; i += KNOWN_LOOKUP_CHUNK_SIZE) {
    const chunk = listedIds.slice(i, i + KNOWN_LOOKUP_CHUNK_SIZE);
    const { data: knownRows, error: knownError } = await supabase
      .from("zvoove_inbound_candidates")
      .select("id, zvoove_resource_id, status")
      .in("zvoove_resource_id", chunk);

    if (knownError) {
      console.error("zvoove_discovery_known_lookup_failed", { code: knownError.code ?? "UNKNOWN" });
      await completeSweep(supabase, sweep.sweepId, { succeeded: false, failureCode: "known_lookup_failed" });
      return {
        outcome: "prerequisite_failed",
        stage: "known_candidates_lookup",
        reason: knownError.code ?? "UNKNOWN",
      };
    }

    for (const row of (knownRows as KnownRow[] | null) ?? []) {
      knownById.set(row.zvoove_resource_id, row);
    }
  }

  // Unknown ids are recorded (staged or discovered, per the sweep's stored
  // continuity decision); known ids are retried only when not terminal.
  const listItemById = new Map(listed.map((c) => [String(c.candidateId), c]));
  const toProcess: string[] = []; // inbound candidate uuids
  let eligibleCount = 0;
  let stagedCount = 0;
  let discoveredCount = 0;
  let recordedCount = 0;
  let recordFailed = false;
  let truncated = false;

  for (const resourceId of listedIds) {
    const known = knownById.get(resourceId);

    if (known) {
      if (!TERMINAL_OR_ADMIN_BLOCKED_STATUSES.has(known.status)) {
        eligibleCount += 1;
        toProcess.push(known.id);
      }
      continue;
    }

    if (recordedCount >= MAX_RECORDS_PER_SWEEP) {
      truncated = true;
      continue;
    }
    recordedCount += 1;

    const item = listItemById.get(resourceId);
    const { data: recordRows, error: recordError } = await supabase.rpc("zvoove_discovery_record_candidate", {
      p_sweep_id: sweep.sweepId,
      p_zvoove_resource_id: resourceId,
      p_zvoove_office_id: item?.officeId ?? (officeIds.length === 1 ? officeIds[0] : null),
      p_entry_date: normalizeEntryDate(item?.entryDate),
    });

    if (recordError) {
      console.error("zvoove_discovery_record_candidate_failed", { code: recordError.code ?? "UNKNOWN" });
      recordFailed = true;
      continue;
    }

    const recorded = (recordRows as { inbound_candidate_id: string; record_outcome: string }[] | null)?.[0];
    if (!recorded) {
      recordFailed = true;
      continue;
    }

    if (recorded.record_outcome === "staged") {
      stagedCount += 1;
    } else if (recorded.record_outcome === "discovered") {
      discoveredCount += 1;
      eligibleCount += 1;
      toProcess.push(recorded.inbound_candidate_id);
    }
    // "existing": a concurrent sweep recorded it first and owns the decision.
  }

  // Safe DB-wide retry (see DB_WIDE_RETRY_STATUSES): picks up rows the list
  // window no longer reaches. Failure to read them is not a discovery
  // failure — they stay durable and are retried next tick.
  const { data: retryRows, error: retryError } = await supabase
    .from("zvoove_inbound_candidates")
    .select("id")
    .in("status", DB_WIDE_RETRY_STATUSES)
    .or(DB_WIDE_RETRY_ORIGIN_FILTER)
    .order("updated_at", { ascending: true })
    .limit(MAX_CANDIDATES_PER_SWEEP);

  if (retryError) {
    console.error("zvoove_discovery_retry_lookup_failed", { code: retryError.code ?? "UNKNOWN" });
  } else {
    for (const row of (retryRows as { id: string }[] | null) ?? []) {
      if (!toProcess.includes(row.id)) {
        eligibleCount += 1;
        toProcess.push(row.id);
      }
    }
  }

  const outcomes: Record<string, number> = {};
  let processedCount = 0;

  for (const inboundCandidateId of toProcess.slice(0, MAX_CANDIDATES_PER_SWEEP)) {
    processedCount += 1;
    let outcomeKey: string;
    try {
      const result = await processZvooveInboundCandidate(inboundCandidateId, "candidate_id");
      outcomeKey = result.outcome;
    } catch (err) {
      console.error("zvoove_discovery_process_candidate_unexpected_error", {
        message: err instanceof Error ? err.name : "UNKNOWN",
      });
      outcomeKey = "unexpected_error";
    }
    outcomes[outcomeKey] = (outcomes[outcomeKey] ?? 0) + 1;
  }

  const succeeded = !recordFailed && !truncated;
  const completed = await completeSweep(
    supabase,
    sweep.sweepId,
    succeeded
      ? { succeeded: true, listedCount: listedIds.length, discoveredCount, stagedCount }
      : {
          succeeded: false,
          failureCode: recordFailed ? "candidate_record_failed" : "too_many_candidates",
          listedCount: listedIds.length,
          discoveredCount,
          stagedCount,
        },
  );

  if (!completed) {
    return { outcome: "prerequisite_failed", stage: "sweep_complete", reason: "UNKNOWN" };
  }

  return {
    outcome: "completed",
    continuity: sweep.continuity,
    continuityAdvanced: succeeded,
    listedCount: listedIds.length,
    eligibleCount,
    stagedCount,
    processedCount,
    outcomes,
  };
}

// Zvoove's entryDate is informational only. Accept the plain YYYY-MM-DD
// form (or an ISO timestamp's date part); anything else is dropped rather
// than risking a failed record call.
function normalizeEntryDate(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return match ? match[1] : null;
}
