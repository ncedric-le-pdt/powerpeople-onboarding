import "server-only";
import { zvooveGet } from "./http-client";
import { zvooveEmployeeSchema, type ZvooveEmployee } from "./schemas/employee";
import { type ZvooveError, zvooveError } from "./errors";

export type GetZvooveEmployeeResult =
  | { success: true; employee: ZvooveEmployee }
  | { success: false; error: ZvooveError };

/**
 * Fetches one employee by its Zvoove resource identifier
 * (GET /temp-staffing-de/v5/employees/{id}) and validates the response
 * against the minimal READ-only employee DTO (see schemas/employee.ts).
 * Exists to support the resource resolver's candidate→employee
 * fallback — no employee PUT, document upload, or export exists yet.
 *
 * No `OfficeIds` query filter is applied — per the OpenAPI spec,
 * omitting it makes the lookup tenant-wide, which is what a resolver
 * that doesn't yet know the applicant's PowerPeople branch needs.
 *
 * Pure read: never writes to Zvoove or to PowerPeople's own database.
 */
export async function getZvooveEmployee(resourceId: string): Promise<GetZvooveEmployeeResult> {
  const result = await zvooveGet(`/temp-staffing-de/v5/employees/${encodeURIComponent(resourceId)}`);

  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = zvooveEmployeeSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: zvooveError("invalid_response") };
  }

  return { success: true, employee: parsed.data };
}
