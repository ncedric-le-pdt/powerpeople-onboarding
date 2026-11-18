import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getZvooveOshCatalog } from "../osh-service";
import { toZvooveOshType, type OshType } from "../schemas/osh";
import type { ZvooveError } from "../errors";

// A Belehrung training can be exported to zvoove OSH only through a VALIDATED mapping row
// (belehrung_osh_mappings, empty by default). Nothing here guesses a key.

export type BelehrungTraining = "sicherheit" | "folgebelehrung";

export type ValidatedOshMapping = {
  training: BelehrungTraining;
  oshType: OshType;
  key: string;
  catalogName: string;
  validatedAt: string;
  validatedBy: string;
};

/** The validated mapping for a training, or null when none exists (export must refuse). "error" fails closed. */
export async function getValidatedOshMapping(training: BelehrungTraining): Promise<ValidatedOshMapping | null | "error"> {
  const { data, error } = await createAdminClient()
    .from("belehrung_osh_mappings")
    .select("training, osh_type, osh_key, catalog_name, validated_at, validated_by")
    .eq("training", training)
    .maybeSingle();
  if (error) {
    console.error("belehrung_osh_mapping_read_failed", { code: error.code ?? "UNKNOWN" });
    return "error";
  }
  if (!data) return null;
  return {
    training: data.training as BelehrungTraining,
    oshType: data.osh_type as OshType,
    key: data.osh_key,
    catalogName: data.catalog_name,
    validatedAt: data.validated_at,
    validatedBy: data.validated_by,
  };
}

export type ValidateOshMappingResult =
  | { success: true }
  | { success: false; reason: "catalog_unreadable"; error: ZvooveError }
  | { success: false; reason: "not_in_catalog" | "store_failed" };

/**
 * Stores a mapping ONLY if the live zvoove catalog (read-only GET) contains exactly this
 * (type, key) entry; the catalog's own name is what gets stored. `validatedBy` is the human who
 * approved the mapping. Never called from a request path or job.
 */
export async function validateAndStoreOshMapping(input: {
  training: BelehrungTraining;
  oshType: OshType;
  key: string;
  validatedBy: string;
}): Promise<ValidateOshMappingResult> {
  const catalog = await getZvooveOshCatalog(input.oshType);
  if (!catalog.success) return { success: false, reason: "catalog_unreadable", error: catalog.error };
  const wantedType = toZvooveOshType(input.oshType);
  const entry = catalog.entries.find(
    (e) => e.key === input.key && (e.oshType === undefined || e.oshType === wantedType) && e.name,
  );
  if (!entry || !entry.name) return { success: false, reason: "not_in_catalog" };

  const { error } = await createAdminClient().rpc("internal_belehrung_osh_mapping_validate", {
    p_training: input.training,
    p_osh_type: input.oshType,
    p_osh_key: input.key,
    p_catalog_name: entry.name,
    p_validated_by: input.validatedBy,
  });
  if (error) {
    console.error("belehrung_osh_mapping_store_failed", { code: error.code ?? "UNKNOWN" });
    return { success: false, reason: "store_failed" };
  }
  return { success: true };
}
