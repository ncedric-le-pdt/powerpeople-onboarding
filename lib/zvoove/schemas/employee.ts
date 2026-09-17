import { z } from "zod";

// READ DTO ONLY — exists solely to support the resource resolver's
// candidate→employee fallback (this ticket). No employee PUT,
// preservation mapper, document upload, or export exists yet, and this
// schema must never be treated as adequate groundwork for any of those.
//
// Validates exactly the fields needed from
// GET /temp-staffing-de/v5/employees/{id} — the OpenAPI spec's
// `EmployeeV5Response` schema (~30 properties total; everything else is
// intentionally unmodeled).
//
// Field-by-field grounding against EmployeeV5Response:
//   id        — integer, required, non-nullable (the API's own resource
//               identifier, distinct from Personalnummer — same caveat
//               as the candidate schema; no separate Personalnummer
//               field exists on this response either).
//   officeId  — integer, required, non-nullable.
//   firstName — ["string","null"], required KEY but the value itself
//               may be null (unlike the candidate schema's firstName,
//               which is non-nullable — the two response shapes are
//               not symmetric).
//   lastName  — same shape as firstName: required key, nullable value.
//   email     — ["string","null"], NOT in `required`.
export const zvooveEmployeeSchema = z.object({
  id: z.number().int(),
  officeId: z.number().int(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  email: z.string().nullable().optional(),
});

export type ZvooveEmployee = z.infer<typeof zvooveEmployeeSchema>;
