import { z } from "zod";

// READ/IMPORT DTO ONLY.
//
// Validates exactly the fields PowerPeople's inbound import (a later
// ticket) and the resource resolver (this ticket) need from
// GET /temp-staffing-de/v3/candidates/{id} — the OpenAPI spec's
// `CandidateDetailsV3Response` schema. That real response has ~35
// properties (gender, birthDate, iban, privacySettings, dispatcherId,
// workPermitDate, ...); everything not declared below is intentionally
// unmodeled and silently dropped by Zod on parse, not preserved.
//
// This schema must NEVER be reused as the candidate PUT preservation
// schema for a future export ticket. GET and PUT are different
// contracts in the OpenAPI spec, and accepting a response here proves
// nothing about which fields are safe to round-trip into a PUT body —
// that requires its own, separately-designed, exhaustive schema.
//
// Field-by-field grounding against CandidateDetailsV3Response:
//   id        — integer, required, non-nullable (the API's own resource
//               identifier — NOT necessarily the same concept as
//               Personalnummer; the spec defines no separate top-level
//               "Personalnummer" property at all — see
//               externalPayrollEmployeeNumber below, which T7 confirmed
//               against the actual OpenAPI spec — "Temp staffing
//               germany.json", CandidateDetailsV3Response — is the
//               correct source instead).
//   officeId  — integer, required, non-nullable.
//   firstName — string, required, non-nullable, minLength 1.
//   lastName  — string, required, non-nullable, minLength 1.
//   email     — ["string","null"], NOT in `required` (key may be
//               absent, or present as null or a string).
//   externalPayrollEmployeeNumber — type ["integer","null"], format
//               int32, NOT in `required` (key may be absent, or
//               present as null or an integer) — confirmed directly
//               against the spec, not inferred from TypeScript or from
//               live response shape alone. Live read-only evidence
//               (four candidates, offices 100/200/300) showed this as
//               an unquoted JSON number, consistent with the spec.
//               This is the resolved Personalnummer source (see
//               lib/zvoove/inbound/personalnummer-resolver.ts) —
//               deliberately never compared against or defaulted from
//               `id`; the two remain independent integers that may
//               coincide or differ.
//   address   — $ref CandidateAddressV3Response, NOT in `required`
//               (key may be absent, or present as explicit null, or a
//               non-null object) — live API evidence (candidate 1303)
//               confirmed the API sends explicit JSON null here, not
//               just an absent key.
//     .phone1 — ["string","null"] on CandidateAddressV3Response, not
//               required there either.
const zvooveCandidateAddressSchema = z.object({
  phone1: z.string().nullable().optional(),
});

export const zvooveCandidateSchema = z.object({
  id: z.number().int(),
  officeId: z.number().int(),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().nullable().optional(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
  address: zvooveCandidateAddressSchema.nullish(),
});

export type ZvooveCandidate = z.infer<typeof zvooveCandidateSchema>;
