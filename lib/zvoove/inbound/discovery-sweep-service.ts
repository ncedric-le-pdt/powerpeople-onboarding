import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveCandidateList } from "../candidate-list-service";
import { processZvooveInboundCandidate } from "./processing-service";
import type { ZvooveErrorCode } from "../errors";

// Statuses this sweep treats as "already settled, never touch again" —
// either successfully imported, or blocked pending a manual,
// out-of-band fix (never auto-retried by design elsewhere in this
// codebase — see zvoove_inbound_requeue_blocked's own header). A row in
// any of these statuses is skipped with zero further Zvoove/DB calls.
const TERMINAL_OR_ADMIN_BLOCKED_STATUSES = new Set([
  "imported",
  "office_unmapped",
  "personalnummer_unresolved",
  "candidate_data_incomplete",
  "candidate_not_found",
]);

// Defensive bound on how many candidates a single sweep will actually
// process (discover/claim/import/invite), independent of how many the
// list call itself returns — mirrors this codebase's own
// MAX_CHANGELOG_PAGES precedent (ingestion-service.ts): a real cycle
// should see at most a handful of new candidates; anything drastically
// larger is treated as anomalous rather than trusted outright.
const MAX_CANDIDATES_PER_SWEEP = 50;

// Discriminated on `outcome` so a genuine "we successfully performed
// discovery, and there happen to be zero relevant candidates today"
// cycle (outcome: "completed", zero counts) is never indistinguishable
// from a sweep that could not reliably perform discovery at all — the
// two were previously conflated into the same zero-count shape, which
// hid a real failure behind what looked like a healthy empty cycle.
// Two distinct failure shapes exist, deliberately not merged into one:
//
//   - "list_failed": the Zvoove candidate-list call itself failed.
//     `reason` carries the underlying ZvooveError code (e.g.
//     "configuration_error" for a missing ZVOOVE_API_KEY, "unauthorized"/
//     "server_error"/"timeout"/etc. for every other list-call failure)
//     straight through, unchanged — the same "never invent a
//     distinction the upstream contract doesn't already give you"
//     discipline classifyOnboardingCycle's own doc comment describes
//     for ingestion's `reason === "configuration_error"`.
//
//   - "prerequisite_failed": a DB read this sweep depends on before it
//     can even attempt the Zvoove call (the office-mapping lookup) or
//     before it can decide which candidates are worth attempting (the
//     known-candidates lookup) failed. `reason` here is a raw Postgres/
//     Supabase error code (or "UNKNOWN"), never a ZvooveErrorCode —
//     this is never a Zvoove-side failure, so it must never be labeled
//     as one. `stage` records which of the two lookups failed, purely
//     for operational triage; the classifier treats both identically.
//
// A per-candidate failure (a discover-RPC error, or
// processZvooveInboundCandidate throwing/returning a failure outcome
// for one candidate) is deliberately NOT represented here — those stay
// inside `outcomes` on the "completed" branch, exactly as before: the
// list call and both prerequisite lookups succeeded, only one
// candidate's own processing didn't, which is an ordinary per-candidate
// business outcome, not a discovery-infrastructure failure.
export type DiscoverySweepSummary =
  | {
      outcome: "completed";
      listedCount: number;
      eligibleCount: number;
      processedCount: number;
      outcomes: Record<string, number>;
    }
  | { outcome: "list_failed"; reason: ZvooveErrorCode }
  | { outcome: "prerequisite_failed"; stage: "office_lookup" | "known_candidates_lookup"; reason: string };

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
 * 2026-09-25 local time in the Office — a UTC-anchored "previous day"
 * would have used the wrong calendar day here.
 *
 * "Previous day" rather than "today" is itself a deliberate overlap: it
 * guarantees a candidate transferred a few minutes after Berlin
 * midnight is still covered, without needing to know CreatedAfter's
 * exact inclusivity semantics (undocumented) — idempotent re-discovery
 * against already-known resource ids makes the wider window free.
 *
 * Implementation note: `Intl.DateTimeFormat` (a JS/Node built-in, no
 * new dependency) resolves "today" correctly across DST transitions —
 * once that Y/M/D triple is known, subtracting one calendar day is
 * plain integer arithmetic via Date.UTC, which already handles
 * month/year rollovers correctly and is never itself subject to DST
 * (it operates on calendar-date components, not a wall-clock instant).
 */
export function previousBerlinCalendarDay(now: Date = new Date()): string {
  const todayInBerlin = BERLIN_DATE_FORMATTER.format(now); // "YYYY-MM-DD"
  const [year, month, day] = todayInBerlin.split("-").map(Number);
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return previous.toISOString().slice(0, 10);
}

// A DB error looking up office mappings (ok: false) is a prerequisite
// failure — distinct from a successful lookup that legitimately finds
// zero mapped offices (ok: true, officeIds: []), which is a normal,
// not-yet-onboarded-any-office state, same category as ingestion's own
// "not_activated". Previously both collapsed into the same `null`
// return, indistinguishable from each other by the caller.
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

/**
 * One fast-discovery tick: list Mannheim (and any other mapped office)
 * Applicant candidates created since yesterday, cheaply classify each
 * returned id against what's already known, and only then
 * discover/claim/process the ones actually worth attempting.
 *
 * No-change cycles are lightweight by construction: with zero eligible
 * ids, this makes exactly one Zvoove call and one indexed DB SELECT —
 * no candidate detail GET, no import RPC, no invitation work.
 *
 * Every eligible id (new, or known-and-retryable) is processed via the
 * existing processZvooveInboundCandidate with personalnummerSource
 * explicitly "candidate_id" — this sweep never touches the changelog's
 * own checkpoint/lease, and never routes through
 * runZvooveInboundProcessingPass (which defaults to the legacy
 * externalPayrollEmployeeNumber resolver, for the changelog's own
 * candidates only).
 */
export async function runZvooveCandidateListDiscoverySweep(): Promise<DiscoverySweepSummary> {
  const supabase = createAdminClient();

  const officeLookup = await getMappedOfficeIds(supabase);
  if (!officeLookup.ok) {
    return { outcome: "prerequisite_failed", stage: "office_lookup", reason: officeLookup.reason };
  }

  const officeIds = officeLookup.officeIds;
  if (officeIds.length === 0) {
    return { outcome: "completed", listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} };
  }

  const listResult = await getZvooveCandidateList({
    officeIds,
    statuses: ["Applicant"],
    createdAfter: previousBerlinCalendarDay(),
  });

  if (!listResult.success) {
    console.error("zvoove_discovery_list_failed", { code: listResult.error.code });
    return { outcome: "list_failed", reason: listResult.error.code };
  }

  const candidateIds = listResult.candidates.map((c) => String(c.candidateId));
  if (candidateIds.length === 0) {
    return { outcome: "completed", listedCount: 0, eligibleCount: 0, processedCount: 0, outcomes: {} };
  }

  const { data: knownRows, error: knownError } = await supabase
    .from("zvoove_inbound_candidates")
    .select("zvoove_resource_id, status")
    .in("zvoove_resource_id", candidateIds);

  if (knownError) {
    console.error("zvoove_discovery_known_lookup_failed", { code: knownError.code ?? "UNKNOWN" });
    return { outcome: "prerequisite_failed", stage: "known_candidates_lookup", reason: knownError.code ?? "UNKNOWN" };
  }

  const knownStatusByResourceId = new Map<string, string>(
    ((knownRows as { zvoove_resource_id: string; status: string }[] | null) ?? []).map((row) => [
      row.zvoove_resource_id,
      row.status,
    ]),
  );

  const eligibleIds = candidateIds.filter((id) => {
    const knownStatus = knownStatusByResourceId.get(id);
    // Unknown ids (no row at all) are always eligible. Known ids are
    // eligible only when NOT in a terminal/administratively-blocked
    // status — database membership/state is authoritative, never a
    // numeric/sequential assumption about the id itself.
    return knownStatus === undefined || !TERMINAL_OR_ADMIN_BLOCKED_STATUSES.has(knownStatus);
  });

  const outcomes: Record<string, number> = {};
  let processedCount = 0;

  for (const resourceId of eligibleIds.slice(0, MAX_CANDIDATES_PER_SWEEP)) {
    const { data: discoverRows, error: discoverError } = await supabase.rpc("zvoove_inbound_discover_candidate_unleased", {
      p_zvoove_resource_id: resourceId,
    });

    if (discoverError) {
      console.error("zvoove_discovery_discover_candidate_failed", { code: discoverError.code ?? "UNKNOWN" });
      continue;
    }

    const discovered = (discoverRows as { id: string }[] | null)?.[0];
    if (!discovered) {
      continue;
    }

    processedCount += 1;
    let outcomeKey: string;
    try {
      const result = await processZvooveInboundCandidate(discovered.id, "candidate_id");
      outcomeKey = result.outcome;
    } catch (err) {
      console.error("zvoove_discovery_process_candidate_unexpected_error", {
        message: err instanceof Error ? err.name : "UNKNOWN",
      });
      outcomeKey = "unexpected_error";
    }
    outcomes[outcomeKey] = (outcomes[outcomeKey] ?? 0) + 1;
  }

  return { outcome: "completed", listedCount: candidateIds.length, eligibleCount: eligibleIds.length, processedCount, outcomes };
}
