import "server-only";
import type { ZodError } from "zod";
import { zvooveGet } from "../http-client";
import { type ZvooveError, zvooveError } from "../errors";
import { zvooveCandidateFullSchema, type ZvooveCandidateFull } from "./schemas/candidate-full";
import { zvooveEmployeeFullSchema, type ZvooveEmployeeFull } from "./schemas/employee-full";
import {
  zvooveCandidateIdentityCoreSchema,
  zvooveEmployeeIdentityCoreSchema,
  type ZvooveIdentityCore,
} from "./schemas/identity-core";
import { describeSchemaIssues } from "./schema-issue-diagnostic";

// Broad-schema GET functions for the export path (Ticket T9.2) — same
// paths as lib/zvoove/candidate-service.ts / employee-service.ts, but
// validated against the preservation-capable schemas instead of the
// narrow inbound-import ones. Deliberately separate functions, not a
// shared helper parameterized by schema, so each stays a simple,
// obviously-correct one-purpose read exactly like its narrow sibling.

// Same `invalid_response` code as before; the marker only lets diagnostics
// tell a schema mismatch from an unparseable body. Only schema field paths,
// issue codes and received JSON types are kept (schema-issue-diagnostic.ts):
// never a value or a response-supplied key.
function schemaValidationFailed(error: ZodError, data: unknown): ZvooveError {
  return {
    ...zvooveError("invalid_response"),
    responseFailure: "schema_validation_failed",
    schemaIssues: describeSchemaIssues(error, data),
  };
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
    return { success: false, error: schemaValidationFailed(parsed.error, result.data) };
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
    return { success: false, error: schemaValidationFailed(parsed.error, result.data) };
  }

  return { success: true, employee: parsed.data };
}

export type GetZvooveIdentityCoreResult =
  | { success: true; identity: ZvooveIdentityCore }
  | { success: false; error: ZvooveError };

// Identity-only reads for the document phases: same endpoints, but only the
// fields needed to verify the resource's identity are validated (see
// schemas/identity-core.ts). Their failures keep the same error vocabulary.
export async function getZvooveCandidateIdentityCore(resourceId: string): Promise<GetZvooveIdentityCoreResult> {
  const result = await zvooveGet(`/temp-staffing-de/v3/candidates/${encodeURIComponent(resourceId)}`);
  if (!result.success) {
    return { success: false, error: result.error };
  }
  const parsed = zvooveCandidateIdentityCoreSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: schemaValidationFailed(parsed.error, result.data) };
  }
  return { success: true, identity: parsed.data };
}

export async function getZvooveEmployeeIdentityCore(resourceId: string): Promise<GetZvooveIdentityCoreResult> {
  const result = await zvooveGet(`/temp-staffing-de/v5/employees/${encodeURIComponent(resourceId)}`);
  if (!result.success) {
    return { success: false, error: result.error };
  }
  const parsed = zvooveEmployeeIdentityCoreSchema.safeParse(result.data);
  if (!parsed.success) {
    return { success: false, error: schemaValidationFailed(parsed.error, result.data) };
  }
  return { success: true, identity: parsed.data };
}
