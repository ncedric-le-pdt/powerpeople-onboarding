import { z } from "zod";

// Minimal read schemas for the document-only export phases (identity
// verification before an upload, and document / receipt reconciliation).
// Those phases never read or write profile fields; they only need to prove
// WHICH person a stored resource id points at: the resource's own `id` and
// the externalPayrollEmployeeNumber the Personalnummer is matched against.
// Both stay strictly typed - an id that is not an integer is a failure, never
// coerced - while every unrelated profile field (address, marital status,
// dispatcher, ...) is deliberately unmodeled, so an optional field zvoove
// changes cannot block a document upload. The structured-update path keeps
// the broad candidate-full / employee-full schemas.

export const zvooveEmployeeIdentityCoreSchema = z.object({
  id: z.number().int(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
});

export const zvooveCandidateIdentityCoreSchema = z.object({
  id: z.number().int(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
});

export type ZvooveIdentityCore = z.infer<typeof zvooveEmployeeIdentityCoreSchema>;
