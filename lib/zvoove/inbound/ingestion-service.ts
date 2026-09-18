import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveCandidateChangelogPage, DEFAULT_PAGE_SIZE } from "./changelog-service";

const OVERLAP_MS = 5 * 60 * 1000; // 5 minutes — absorbs undocumented From/To boundary and timezone ambiguity

// Independent safety bound on the pagination loop (Ticket T8C) — never
// trust metadata.totalPages alone to decide how many requests are safe
// to make. Chosen to stay well inside the surrounding scheduled-
// execution envelope, not just under the ingestion lease's own
// staleness threshold:
//   - each page fetch times out at 10s (REQUEST_TIMEOUT_MS in
//     http-client.ts), so a worst-case run where every page fetch takes
//     the full timeout spends 15 * 10s = 150s on fetches alone.
//   - the systemd service's own curl --max-time is 240s — the one real
//     ceiling this bound must stay meaningfully under, not just survive
//     via fencing. 150s of worst-case fetch time leaves 90s of headroom
//     inside that 240s envelope for everything pagination itself
//     doesn't account for: up to 15 * 20 = 300 candidate-discovery RPC
//     calls in the (extreme, all-Inserted) worst case, the final
//     checkpoint-advancement call, and ordinary response-handling/
//     orchestration overhead — comfortable margin even if those RPCs
//     ran unusually slowly, not a razor's-edge fit.
//   - 150s worst case is also comfortably under the 30-minute ingestion-
//     lease staleness threshold, so a legitimately slow-but-succeeding
//     run still can't have its own lease stolen out from under it.
//   - in realistic conditions (real page-fetch latency far below the
//     10s ceiling), 15 pages completes in well under 15s.
//   - 15 pages at the 20-record PageSize this client always requests is
//     300 records per run — comfortably enough for real 5-10 minute
//     steady-state polling, deliberately not sized to silently absorb
//     an enormous catch-up backlog: a legitimate backlog beyond this
//     must fail closed (see below) and wait for an operator, not run an
//     ever-longer cycle that fights the scheduler's own 5-minute
//     cadence and the caller's 240s execution envelope.
const MAX_CHANGELOG_PAGES = 15;

export type IngestionRunOutcome =
  | { outcome: "not_activated" }
  | { outcome: "lease_busy" }
  | { outcome: "completed"; discovered: number; pagesRead: number; advancedTo: string }
  | { outcome: "failed"; reason: string; pagesRead: number };

/**
 * One ingestion tick over GET /temp-staffing-de/v3/candidates/changelog:
 * acquire the fencing-token lease, page through the From/To window
 * (never LastId — see changelog-service.ts), durably upsert every
 * "Inserted" candidate id as a discovery, and only then advance the
 * checkpoint. Any failure at any point (page fetch, validation, a
 * superseded lease) aborts without advancing the checkpoint — the next
 * tick re-reads the same (now wider) window, safely, since discovery
 * upserts are idempotent regardless of who performs them.
 *
 * Never creates an applicant, a zvoove_links row, or sends email — this
 * is pure changelog ingestion into durable work items.
 */
export async function runZvooveInboundIngestion(): Promise<IngestionRunOutcome> {
  const supabase = createAdminClient();

  const { data: leaseRows, error: leaseError } = await supabase.rpc("zvoove_inbound_acquire_ingestion_lease");

  if (leaseError) {
    if (leaseError.code === "P0002") {
      return { outcome: "not_activated" };
    }
    console.error("zvoove_inbound_ingestion_lease_acquire_failed", { code: leaseError.code ?? "UNKNOWN" });
    return { outcome: "failed", reason: leaseError.code ?? "UNKNOWN", pagesRead: 0 };
  }

  const leaseRow = (
    leaseRows as
      | { ingestion_claim_token: string; last_confirmed_to: string; initial_window_completed_at: unknown }[]
      | null
  )?.[0];
  if (!leaseRow) {
    return { outcome: "lease_busy" };
  }

  const token = leaseRow.ingestion_claim_token;

  // The very first successful polling epoch after activation must never
  // use the normal backward overlap (Ticket T8B Part 2) — a query
  // starting before T0 could surface historical candidates. This is
  // driven solely by the explicit, durable initial_window_completed_at
  // flag (NULL until the first successful zvoove_inbound_advance_checkpoint
  // call, then never touched again) — never inferred from
  // last_confirmed_to === activated_at, which is not a sound invariant
  // (see that migration's own header comment for why).
  //
  // This field is safety-critical, so its shape is validated explicitly
  // rather than trusted via a bare type cast: NULL means "must not
  // overlap," a valid timestamp means "overlap is safe," and anything
  // else (missing/undefined/malformed — e.g. a stale PostgREST schema
  // cache still serving the pre-migration three-column response shape)
  // must fail closed rather than silently falling through to the
  // overlap branch, which would otherwise reintroduce the exact
  // T0-crossing query this ticket exists to prevent. No changelog
  // request is made in that case.
  const initialWindowCompletedAt = parseInitialWindowCompletedAt(leaseRow.initial_window_completed_at);
  if (initialWindowCompletedAt === "invalid") {
    console.error("zvoove_inbound_acquire_ingestion_lease_invalid_shape", {});
    await releaseLeaseBestEffort(supabase, token);
    return { outcome: "failed", reason: "invalid_lease_shape", pagesRead: 0 };
  }

  const windowFrom =
    initialWindowCompletedAt === null
      ? leaseRow.last_confirmed_to
      : new Date(new Date(leaseRow.last_confirmed_to).getTime() - OVERLAP_MS).toISOString();
  const windowTo = new Date().toISOString();

  let pagesRead = 0;
  let discovered = 0;
  // 0-based — confirmed by live investigation (Ticket T8C): the server
  // paginates candidates 0..totalPages-1, never starting at 1. Sending
  // PageNumber=1 first (the pre-T8C behavior) always skipped the true
  // first page's records.
  let pageNumber = 0;

  while (true) {
    if (pagesRead >= MAX_CHANGELOG_PAGES) {
      console.error("zvoove_inbound_ingestion_max_pages_exceeded", {});
      await releaseLeaseBestEffort(supabase, token);
      return { outcome: "failed", reason: "max_pages_exceeded", pagesRead };
    }

    const pageResult = await getZvooveCandidateChangelogPage({
      from: windowFrom,
      to: windowTo,
      pageNumber,
      pageSize: DEFAULT_PAGE_SIZE,
    });

    if (!pageResult.success) {
      await releaseLeaseBestEffort(supabase, token);
      return { outcome: "failed", reason: pageResult.error.code, pagesRead };
    }
    pagesRead += 1;

    const { metadata } = pageResult.page;

    // Fail closed if the server didn't answer the exact question this
    // request asked (Ticket T8C) — checked per page, not just on the
    // first one. Confirmed live to be currently echoed faithfully; a
    // mismatch here is a stronger, more direct signal of a genuine
    // problem than continuing to trust unvalidated metadata would be.
    if (metadata.pageNumber !== pageNumber || metadata.pageSize !== DEFAULT_PAGE_SIZE) {
      console.error("zvoove_inbound_page_metadata_mismatch", {});
      await releaseLeaseBestEffort(supabase, token);
      return { outcome: "failed", reason: "page_metadata_mismatch", pagesRead };
    }

    // zvooveCandidateChangelogPageSchema already guarantees totalPages
    // is an integer (z.number().int()) — it does not, and cannot via a
    // bare type check, guarantee it is non-negative. A negative value
    // is nonsensical and must never be trusted to drive pagination
    // (see the corrected termination condition below, which would
    // otherwise silently treat it as "no more pages" with no signal
    // that the metadata itself was invalid).
    if (metadata.totalPages < 0) {
      console.error("zvoove_inbound_invalid_total_pages", {});
      await releaseLeaseBestEffort(supabase, token);
      return { outcome: "failed", reason: "invalid_total_pages", pagesRead };
    }

    const insertedResourceIds = (pageResult.page.data ?? [])
      .filter((entry) => entry.status === "Inserted")
      .map((entry) => String(entry.candidateId));

    for (const resourceId of insertedResourceIds) {
      const { error: discoverError } = await supabase.rpc("zvoove_inbound_discover_candidate", {
        p_ingestion_claim_token: token,
        p_zvoove_resource_id: resourceId,
      });

      if (discoverError) {
        console.error("zvoove_inbound_discover_candidate_failed", { code: discoverError.code ?? "UNKNOWN" });
        await releaseLeaseBestEffort(supabase, token);
        return { outcome: "failed", reason: discoverError.code ?? "UNKNOWN", pagesRead };
      }
      discovered += 1;
    }

    // Corrected 0-based termination (Ticket T8C): totalPages is a page
    // COUNT (valid indices 0..totalPages-1), so the last valid index is
    // totalPages-1, not totalPages itself. Deliberately reads THIS
    // page's own totalPages on every iteration — never frozen from
    // page 0 — since the OpenAPI contract does not document snapshot
    // pagination or a stable totalPages across separate requests, and a
    // live-changing changelog is not currently proven to be an error.
    // The independent MAX_CHANGELOG_PAGES bound above is what protects
    // against a moving or malformed target, not an assumption that
    // totalPages must stay constant.
    if (pageNumber + 1 >= metadata.totalPages) {
      break;
    }
    pageNumber += 1;
  }

  const { data: advanceRows, error: advanceError } = await supabase.rpc("zvoove_inbound_advance_checkpoint", {
    p_token: token,
    p_new_to: windowTo,
  });

  if (advanceError) {
    console.error("zvoove_inbound_advance_checkpoint_failed", { code: advanceError.code ?? "UNKNOWN" });
    return { outcome: "failed", reason: advanceError.code ?? "UNKNOWN", pagesRead };
  }

  const advanceRow = (advanceRows as { last_confirmed_to: string }[] | null)?.[0];
  if (!advanceRow) {
    // Lease was superseded between the page loop finishing and this
    // call — this run's result is discarded, a newer run is
    // authoritative. Not an error worth alarming on.
    return { outcome: "failed", reason: "lease_superseded", pagesRead };
  }

  return { outcome: "completed", discovered, pagesRead, advancedTo: advanceRow.last_confirmed_to };
}

/**
 * Validates the one safety-critical field in the lease-acquisition
 * response: initial_window_completed_at must be exactly `null` (the
 * bootstrap/no-overlap phase) or a string that parses to a valid date
 * (the steady-state/overlap phase). Anything else — undefined, a
 * missing property, a non-string, or a string that fails to parse — is
 * reported as "invalid", never silently treated as either phase.
 */
function parseInitialWindowCompletedAt(value: unknown): string | null | "invalid" {
  if (value === null) return null;
  if (typeof value === "string" && !Number.isNaN(new Date(value).getTime())) return value;
  return "invalid";
}

async function releaseLeaseBestEffort(
  supabase: ReturnType<typeof createAdminClient>,
  token: string,
): Promise<void> {
  const { error } = await supabase.rpc("zvoove_inbound_release_ingestion_lease", { p_token: token });
  if (error) {
    console.error("zvoove_inbound_release_ingestion_lease_failed", { code: error.code ?? "UNKNOWN" });
  }
}
