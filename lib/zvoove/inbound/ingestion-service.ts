import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveCandidateChangelogPage } from "./changelog-service";

const OVERLAP_MS = 5 * 60 * 1000; // 5 minutes — absorbs undocumented From/To boundary and timezone ambiguity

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

  const leaseRow = (leaseRows as { ingestion_claim_token: string; last_confirmed_to: string }[] | null)?.[0];
  if (!leaseRow) {
    return { outcome: "lease_busy" };
  }

  const token = leaseRow.ingestion_claim_token;
  const windowFrom = new Date(new Date(leaseRow.last_confirmed_to).getTime() - OVERLAP_MS).toISOString();
  const windowTo = new Date().toISOString();

  let pagesRead = 0;
  let discovered = 0;
  let pageNumber = 1;

  while (true) {
    const pageResult = await getZvooveCandidateChangelogPage({ from: windowFrom, to: windowTo, pageNumber });

    if (!pageResult.success) {
      await releaseLeaseBestEffort(supabase, token);
      return { outcome: "failed", reason: pageResult.error.code, pagesRead };
    }
    pagesRead += 1;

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

    if (pageNumber >= pageResult.page.metadata.totalPages) {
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

async function releaseLeaseBestEffort(
  supabase: ReturnType<typeof createAdminClient>,
  token: string,
): Promise<void> {
  const { error } = await supabase.rpc("zvoove_inbound_release_ingestion_lease", { p_token: token });
  if (error) {
    console.error("zvoove_inbound_release_ingestion_lease_failed", { code: error.code ?? "UNKNOWN" });
  }
}
