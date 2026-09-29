import "server-only";
import { zvooveGet, zvoovePut } from "../http-client";
import { isValidSocialSecurityNumber, normalizeSocialSecurityNumber } from "@/lib/utils/social-security-number";
import {
  candidateSocialInsuranceResponseSchema,
  employeeInformationResponseSchema,
  type SocialInsuranceData,
} from "./schemas/social-insurance";
import type { ExportErrorCode } from "./errors";

/**
 * Ticket P1-A3 — the Sozialversicherungsnummer phase of the structured
 * export. PowerPeople owns ONLY `socialSecurityNumber`; every insurance
 * entry (Krankenkasse, group, pension status, dates, occupation) is
 * Zvoove-owned and must never be cleared or replaced.
 *
 * Why the PUT is gated on a provably EMPTY insurance list (not a
 * round-trip): per the official OpenAPI contract, both social-insurance
 * PUTs (candidate v3, employee v1) take `insurances` described as "the
 * list of insurance entries to replace the existing ones", and the
 * contract documents no behavior for an omitted/null `insurances`. The
 * candidate write entry additionally requires `occupation`, which
 * InsuranceResponse does not return, so existing candidate entries
 * cannot be written back without inventing values. So:
 *
 *   - Zvoove already holds the same number        -> no PUT
 *   - Zvoove holds an explicit empty list ([])    -> PUT
 *     `{ socialSecurityNumber }` only; with nothing to preserve, the
 *     undocumented omission semantics cannot destroy anything
 *   - anything else (entries present, or `insurances` null/absent, so
 *     emptiness is unproven)                      -> no PUT, blocked
 *
 * `insurances` is omitted from the PUT, never sent as []: under a
 * "null keeps" reading, omitting also preserves an entry added
 * concurrently between the GET and the PUT; under a "null replaces"
 * reading it is no worse than [].
 */

export type SocialSecurityNumberTarget = { success: true; value: string | null } | { success: false };

/** PP value -> normalized export target; null when PP has no value. Validates before any write happens. */
export function canonicalSocialSecurityNumber(raw: string | null): SocialSecurityNumberTarget {
  if (raw === null) {
    return { success: true, value: null };
  }
  const normalized = normalizeSocialSecurityNumber(raw);
  if (normalized === "") {
    return { success: true, value: null };
  }
  return isValidSocialSecurityNumber(normalized) ? { success: true, value: normalized } : { success: false };
}

export type SocialInsuranceExportResult =
  | { outcome: "not_applicable" }
  | { outcome: "already_current" }
  | { outcome: "updated" }
  | { outcome: "verification_mismatch" }
  | { outcome: "failed"; errorCode: ExportErrorCode; writeAttempted: boolean };

function socialInsurancePath(resourceType: "candidate" | "employee", resourceId: string): string {
  return resourceType === "candidate"
    ? `/temp-staffing-de/v3/candidates/${encodeURIComponent(resourceId)}/social-insurance-data`
    : `/temp-staffing-de/v1/employees/${encodeURIComponent(resourceId)}/social-insurance-data`;
}

async function readSocialInsuranceData(
  resourceType: "candidate" | "employee",
  resourceId: string,
): Promise<{ success: true; data: SocialInsuranceData } | { success: false }> {
  if (resourceType === "candidate") {
    const result = await zvooveGet(socialInsurancePath("candidate", resourceId));
    if (!result.success) return { success: false };
    const parsed = candidateSocialInsuranceResponseSchema.safeParse(result.data);
    return parsed.success ? { success: true, data: parsed.data } : { success: false };
  }

  // No employee social-insurance GET exists — the contract exposes the
  // same SocialInsuranceDataResponse as EmployeeInformationResponse.socialSecurityData.
  const result = await zvooveGet(`/temp-staffing-de/v1/employees/${encodeURIComponent(resourceId)}/information`);
  if (!result.success) return { success: false };
  const parsed = employeeInformationResponseSchema.safeParse(result.data);
  return parsed.success ? { success: true, data: parsed.data.socialSecurityData } : { success: false };
}

function currentNumber(data: SocialInsuranceData): string | null {
  const value = data.socialSecurityNumber;
  if (value === null || value === undefined) return null;
  const normalized = normalizeSocialSecurityNumber(value);
  return normalized === "" ? null : normalized;
}

function insurancesProvablyEmpty(data: SocialInsuranceData): boolean {
  return Array.isArray(data.insurances) && data.insurances.length === 0;
}

/**
 * Never logs, and never returns, the number itself or any response
 * body — only the closed outcome/error vocabulary above.
 */
export async function exportSocialSecurityNumber(
  resourceType: "candidate" | "employee",
  resourceId: string,
  target: string | null,
): Promise<SocialInsuranceExportResult> {
  if (target === null) {
    return { outcome: "not_applicable" };
  }

  const before = await readSocialInsuranceData(resourceType, resourceId);
  if (!before.success) {
    return { outcome: "failed", errorCode: "zvoove_read_failed", writeAttempted: false };
  }

  if (currentNumber(before.data) === target) {
    return { outcome: "already_current" };
  }

  if (!insurancesProvablyEmpty(before.data)) {
    return { outcome: "failed", errorCode: "zvoove_social_insurance_update_blocked", writeAttempted: false };
  }

  const putResult = await zvoovePut(socialInsurancePath(resourceType, resourceId), { socialSecurityNumber: target });
  if (!putResult.success) {
    return { outcome: "failed", errorCode: "zvoove_write_failed", writeAttempted: true };
  }

  const after = await readSocialInsuranceData(resourceType, resourceId);
  if (!after.success) {
    return { outcome: "failed", errorCode: "zvoove_verification_failed", writeAttempted: true };
  }

  // Verified only when the number matches AND the insurance list is
  // still exactly as it was (empty) — anything else needs a human.
  if (currentNumber(after.data) === target && insurancesProvablyEmpty(after.data)) {
    return { outcome: "updated" };
  }
  return { outcome: "verification_mismatch" };
}
