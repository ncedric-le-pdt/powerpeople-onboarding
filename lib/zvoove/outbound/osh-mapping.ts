import "server-only";
import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveOshCatalog } from "../osh-service";
import { toZvooveOshType, type OshType } from "../schemas/osh";
import type { ZvooveError } from "../errors";

// A Belehrung training can be exported to zvoove OSH only through an APPROVED mapping row
// (belehrung_osh_mappings, empty by default). Nothing here guesses a key.
//
// Activating a mapping is two explicit, audited steps (see 20261119220000_belehrung_osh_mapping_approval.sql):
//   1. propose  - read the zvoove catalog, record the exact (type, key, name) entry and its hash;
//   2. approve  - re-read the catalog (the entry must be unchanged) and pass the approver's sentence,
//                 which must equal approvalStatement(...) character for character.
// Every step is an immutable audit event. A mapping in use is never replaced: revoke it first.
// Nothing in this module writes to zvoove; the only zvoove call is the read-only catalog GET.

export type BelehrungTraining = "sicherheit" | "folgebelehrung";

export type ValidatedOshMapping = {
  training: BelehrungTraining;
  oshType: OshType;
  key: string;
  catalogName: string;
  validatedAt: string;
  validatedBy: string;
};

/**
 * The approved mapping for a training, or null when none exists (export must refuse). A row without an
 * approval event is treated as no mapping. "error" fails closed.
 */
export async function getValidatedOshMapping(training: BelehrungTraining): Promise<ValidatedOshMapping | null | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_osh_mappings")
    .select("training, osh_type, osh_key, catalog_name, validated_at, validated_by, approval_event_id")
    .eq("training", training)
    .maybeSingle();
  if (error) {
    console.error("belehrung_osh_mapping_read_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  if (!data || !data.approval_event_id) return null;
  return {
    training: data.training as BelehrungTraining,
    oshType: data.osh_type as OshType,
    key: data.osh_key,
    catalogName: data.catalog_name,
    validatedAt: data.validated_at,
    validatedBy: data.validated_by,
  };
}

/** The sentence an approver must submit, built exactly like the database builds the expected one. */
export function approvalStatement(training: BelehrungTraining, oshType: OshType, key: string, catalogName: string): string {
  return `Ich genehmige die Zuordnung ${training} -> ${oshType} ${key} (${catalogName})`;
}

/** sha256 of the canonical catalog entry; the same entry always gives the same hash. */
export function oshCatalogEntryHash(entry: { oshType: OshType; key: string; name: string }): string {
  return createHash("sha256")
    .update(JSON.stringify({ oshType: toZvooveOshType(entry.oshType), key: entry.key, name: entry.name }))
    .digest("hex");
}

type CatalogLookup =
  | { success: true; name: string; hash: string }
  | { success: false; reason: "catalog_unreadable"; error: ZvooveError }
  | { success: false; reason: "not_in_catalog" };

/** Reads the live catalog (read-only GET) and finds exactly this (type, key). */
async function lookupCatalogEntry(oshType: OshType, key: string): Promise<CatalogLookup> {
  const catalog = await getZvooveOshCatalog(oshType);
  if (!catalog.success) return { success: false, reason: "catalog_unreadable", error: catalog.error };
  const wantedType = toZvooveOshType(oshType);
  const matches = catalog.entries.filter(
    (e) => e.key === key && (e.oshType === undefined || e.oshType === wantedType) && e.name,
  );
  // Exactly one: an ambiguous key is never proposed.
  if (matches.length !== 1 || !matches[0].name) return { success: false, reason: "not_in_catalog" };
  const name = matches[0].name;
  return { success: true, name, hash: oshCatalogEntryHash({ oshType, key, name }) };
}

export type ProposeOshMappingResult =
  | { success: true; proposalId: string; catalogName: string; statement: string }
  | { success: false; reason: "catalog_unreadable"; error: ZvooveError }
  | { success: false; reason: "not_in_catalog" | "store_failed" };

/** Step 1. Records a proposal for a catalog entry that really exists in zvoove. Activates nothing. */
export async function proposeOshMapping(input: {
  training: BelehrungTraining;
  oshType: OshType;
  key: string;
  proposedBy: string;
}): Promise<ProposeOshMappingResult> {
  const found = await lookupCatalogEntry(input.oshType, input.key);
  if (!found.success) return found;

  const { data, error } = await createAdminClient().rpc("belehrung_osh_mapping_propose", {
    p_training: input.training,
    p_osh_type: input.oshType,
    p_osh_key: input.key,
    p_catalog_name: found.name,
    p_catalog_entry_sha256: found.hash,
    p_actor: input.proposedBy,
  });
  if (error || typeof data !== "string") {
    console.error("belehrung_osh_mapping_propose_failed", { code: error?.code ?? "UNKNOWN" });
    return { success: false, reason: "store_failed" };
  }
  return {
    success: true,
    proposalId: data,
    catalogName: found.name,
    statement: approvalStatement(input.training, input.oshType, input.key, found.name),
  };
}

export type ApproveOshMappingResult =
  | { success: true; outcome: "approved" | "already_approved"; eventId: string }
  | { success: false; reason: "catalog_unreadable"; error: ZvooveError }
  | {
      success: false;
      reason:
        | "unknown_proposal"
        | "superseded"
        | "catalog_changed"
        | "statement_mismatch"
        | "mapping_active"
        | "invalid"
        | "store_failed";
    };

const APPROVE_ERRORS: Record<string, Exclude<Extract<ApproveOshMappingResult, { success: false }>["reason"], "catalog_unreadable">> = {
  P0002: "unknown_proposal",
  P0004: "invalid",
  P0007: "catalog_changed",
  P0008: "superseded",
  P0009: "mapping_active",
  P0011: "statement_mismatch",
};

/**
 * Step 2. The proposed entry is read from the catalog AGAIN; it must still exist with the same name. The
 * database then checks the proposal is the newest of its training, the entry is unchanged and `statement`
 * equals approvalStatement(...) exactly. Only then is the mapping written.
 */
export async function approveOshMapping(input: {
  proposalId: string;
  approvedBy: string;
  statement: string;
}): Promise<ApproveOshMappingResult> {
  const supabase = createAdminClient();
  const { data: proposal, error: readError } = await supabase
    .from("belehrung_osh_mapping_events")
    .select("osh_type, osh_key, catalog_name, catalog_entry_sha256")
    .eq("id", input.proposalId)
    .eq("event_type", "proposed")
    .maybeSingle();
  if (readError) {
    console.error("belehrung_osh_mapping_proposal_read_failed", { code: readError.code ?? "UNKNOWN" });
    return { success: false, reason: "store_failed" };
  }
  if (!proposal) return { success: false, reason: "unknown_proposal" };

  const live = await lookupCatalogEntry(proposal.osh_type as OshType, proposal.osh_key);
  if (!live.success) {
    if (live.reason === "catalog_unreadable") return { success: false, reason: "catalog_unreadable", error: live.error };
    return { success: false, reason: "catalog_changed" };
  }

  const { data, error } = await supabase.rpc("belehrung_osh_mapping_approve", {
    p_proposal_id: input.proposalId,
    p_approver: input.approvedBy,
    p_statement: input.statement,
    p_catalog_name: live.name,
    p_catalog_entry_sha256: live.hash,
  });
  if (error) {
    const reason = APPROVE_ERRORS[error.code ?? ""];
    if (!reason) console.error("belehrung_osh_mapping_approve_failed", { code: error.code ?? "UNKNOWN" });
    return { success: false, reason: reason ?? "store_failed" };
  }
  const outcome = (data as { outcome?: string; event_id?: string } | null) ?? {};
  if ((outcome.outcome !== "approved" && outcome.outcome !== "already_approved") || typeof outcome.event_id !== "string") {
    return { success: false, reason: "store_failed" };
  }
  return { success: true, outcome: outcome.outcome, eventId: outcome.event_id };
}

export type RevokeOshMappingResult = { success: true; revoked: boolean } | { success: false; reason: "invalid" | "store_failed" };

/** Withdraws the approved mapping of a training; its export stops at once. History is kept. */
export async function revokeOshMapping(input: {
  training: BelehrungTraining;
  revokedBy: string;
  reason: string;
}): Promise<RevokeOshMappingResult> {
  const { data, error } = await createAdminClient().rpc("belehrung_osh_mapping_revoke", {
    p_training: input.training,
    p_actor: input.revokedBy,
    p_reason: input.reason,
  });
  if (error) {
    if (error.code === "P0004") return { success: false, reason: "invalid" };
    console.error("belehrung_osh_mapping_revoke_failed", { code: error.code ?? "UNKNOWN" });
    return { success: false, reason: "store_failed" };
  }
  return { success: true, revoked: data === true };
}

export type OshMappingOverview = {
  mappings: {
    training: string;
    oshType: string;
    key: string;
    catalogName: string;
    validatedAt: string;
    validatedBy: string;
    approvalEventId: string | null;
  }[];
  events: {
    id: string;
    eventType: string;
    training: string;
    oshType: string;
    key: string;
    catalogName: string;
    catalogEntrySha256: string;
    actor: string;
    proposalId: string | null;
    createdAt: string;
  }[];
};

/** Current mappings and the latest audit events, for the operator. Reads only. */
export async function getOshMappingOverview(limit = 50): Promise<OshMappingOverview | "error"> {
  const supabase = createAdminClient();
  const [mappings, events] = await Promise.all([
    supabase
      .from("belehrung_osh_mappings")
      .select("training, osh_type, osh_key, catalog_name, validated_at, validated_by, approval_event_id")
      .order("training"),
    supabase
      .from("belehrung_osh_mapping_events")
      .select("id, event_type, training, osh_type, osh_key, catalog_name, catalog_entry_sha256, actor, proposal_id, created_at")
      .order("created_at", { ascending: false })
      .limit(limit),
  ]);
  if (mappings.error || events.error) {
    console.error("belehrung_osh_mapping_overview_failed", { code: mappings.error?.code ?? events.error?.code ?? "UNKNOWN" });
    return "error";
  }
  return {
    mappings: (mappings.data ?? []).map((m) => ({
      training: m.training,
      oshType: m.osh_type,
      key: m.osh_key,
      catalogName: m.catalog_name,
      validatedAt: m.validated_at,
      validatedBy: m.validated_by,
      approvalEventId: m.approval_event_id ?? null,
    })),
    events: (events.data ?? []).map((e) => ({
      id: e.id,
      eventType: e.event_type,
      training: e.training,
      oshType: e.osh_type,
      key: e.osh_key,
      catalogName: e.catalog_name,
      catalogEntrySha256: e.catalog_entry_sha256,
      actor: e.actor,
      proposalId: e.proposal_id ?? null,
      createdAt: e.created_at,
    })),
  };
}
