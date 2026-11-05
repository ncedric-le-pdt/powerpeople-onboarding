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
//
// firstName / lastName are the one profile exception: they are the secondary
// verification signal used only when the Personalnummer cannot be resolved
// conclusively. They are read leniently (a missing, null or wrongly typed name
// is simply "no name signal") so a name field can never block a document
// upload whose Personalnummer already matches.

const optionalName = z.string().nullable().optional().catch(undefined);

export const zvooveEmployeeIdentityCoreSchema = z.object({
  id: z.number().int(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
  firstName: optionalName,
  lastName: optionalName,
});

export const zvooveCandidateIdentityCoreSchema = z.object({
  id: z.number().int(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
  firstName: optionalName,
  lastName: optionalName,
});

export type ZvooveIdentityCore = z.infer<typeof zvooveEmployeeIdentityCoreSchema>;
