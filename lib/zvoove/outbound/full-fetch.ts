import "server-only";
import { zvooveGet } from "../http-client";
import { type ZvooveError, zvooveError } from "../errors";
import { zvooveCandidateFullSchema, type ZvooveCandidateFull } from "./schemas/candidate-full";
import { zvooveEmployeeFullSchema, type ZvooveEmployeeFull } from "./schemas/employee-full";

// Broad-schema GET functions for the export path (Ticket T9.2) — same
// paths as lib/zvoove/candidate-service.ts / employee-service.ts, but
// validated against the preservation-capable schemas instead of the
// narrow inbound-import ones. Deliberately separate functions, not a
// shared helper parameterized by schema, so each stays a simple,
// obviously-correct one-purpose read exactly like its narrow sibling.

// Same `invalid_response` code as before; the marker only lets diagnostics
// tell a schema mismatch from an unparseable body. No issue details (field
// names, values, messages) are kept.
function schemaValidationFailed(): ZvooveError {
  return { ...zvooveError("invalid_response"), responseFailure: "schema_validation_failed" };
}

export type GetZvooveCandidateFullResult =
  | { success: true; candidate: ZvooveCandidateFull }
  | { success: false; error: ZvooveError };

export async function getZvooveCandidateFull(resourceId: string): Promise<GetZvooveCandidateFullResult> {
  const result = await zvooveGet(`/temp-staffing-de/v3/candidates/${encodeURIComponent(resourceId)}`);

  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = zvooveCandidateFullSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: schemaValidationFailed() };
  }

  return { success: true, candidate: parsed.data };
}

export type GetZvooveEmployeeFullResult =
  | { success: true; employee: ZvooveEmployeeFull }
  | { success: false; error: ZvooveError };

export async function getZvooveEmployeeFull(resourceId: string): Promise<GetZvooveEmployeeFullResult> {
  const result = await zvooveGet(`/temp-staffing-de/v5/employees/${encodeURIComponent(resourceId)}`);

  if (!result.success) {
    return { success: false, error: result.error };
  }

  const parsed = zvooveEmployeeFullSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: schemaValidationFailed() };
  }

  return { success: true, employee: parsed.data };
}
