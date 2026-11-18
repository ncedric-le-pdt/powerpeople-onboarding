import "server-only";
import { zvooveGet } from "./http-client";
import { type ZvooveError, zvooveError } from "./errors";
import {
  toZvooveOshType,
  zvooveEmployeeOshListSchema,
  zvooveOshCatalogSchema,
  type OshType,
  type ZvooveEmployeeOshRecord,
  type ZvooveOshCatalogEntry,
} from "./schemas/osh";

// READ-ONLY zvoove OSH access. No POST/PUT exists in this module; the write path is a separate,
// gated outbound module (lib/zvoove/outbound/) so a read can never be turned into a write by accident.

export type GetOshCatalogResult =
  | { success: true; entries: ZvooveOshCatalogEntry[] }
  | { success: false; error: ZvooveError };

/** GET /temp-staffing-de/v1/employees/osh-catalog, optionally narrowed to one OSH type. */
export async function getZvooveOshCatalog(oshType?: OshType): Promise<GetOshCatalogResult> {
  const query = oshType ? `?oshType=${toZvooveOshType(oshType)}` : "";
  const result = await zvooveGet(`/temp-staffing-de/v1/employees/osh-catalog${query}`);
  if (!result.success) return { success: false, error: result.error };
  const parsed = zvooveOshCatalogSchema.safeParse(result.data);
  if (!parsed.success) return { success: false, error: zvooveError("invalid_response") };
  return { success: true, entries: parsed.data };
}

export type GetEmployeeOshResult =
  | { success: true; records: ZvooveEmployeeOshRecord[] }
  | { success: false; error: ZvooveError };

/**
 * GET /temp-staffing-de/v1/employees/{id}/osh. `validOn` (YYYY-MM-DD) selects the date the records are
 * evaluated on; the API default is today, which hides records already expired or not yet valid, so a
 * duplicate check for a historical period must pass the period's own date.
 */
export async function getZvooveEmployeeOsh(employeeId: string, validOn?: string): Promise<GetEmployeeOshResult> {
  if (!/^\d+$/.test(employeeId)) return { success: false, error: zvooveError("invalid_response") };
  const query = validOn ? `?validOn=${encodeURIComponent(validOn)}` : "";
  const result = await zvooveGet(`/temp-staffing-de/v1/employees/${employeeId}/osh${query}`);
  if (!result.success) return { success: false, error: result.error };
  const parsed = zvooveEmployeeOshListSchema.safeParse(result.data);
  if (!parsed.success) return { success: false, error: zvooveError("invalid_response") };
  return { success: true, records: parsed.data };
}
