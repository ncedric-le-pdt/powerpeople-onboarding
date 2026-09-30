import { z } from "zod";

// Ticket P1-A3 — read schemas for the Sozialversicherungsnummer export,
// scoped to exactly what the social-insurance phase reads (same "only
// model what's used" discipline as employee-document.ts).
//
// SocialInsuranceDataResponse (OpenAPI): `socialSecurityNumber` and
// `insurances` are both nullable. Insurance entries are deliberately NOT
// modeled field-by-field: this ticket never round-trips them (the
// candidate write contract requires `occupation`, which the read
// response does not carry), so the phase only needs to know whether the
// list is provably empty. Entries are kept as `unknown` so an unexpected
// entry shape can never make a non-empty list parse as empty.
export const socialInsuranceDataSchema = z.object({
  socialSecurityNumber: z.string().nullable().optional(),
  insurances: z.array(z.unknown()).nullable().optional(),
});
export type SocialInsuranceData = z.infer<typeof socialInsuranceDataSchema>;

// GET /temp-staffing-de/v3/candidates/{id}/social-insurance-data
export const candidateSocialInsuranceResponseSchema = socialInsuranceDataSchema;

// GET /temp-staffing-de/v1/employees/{id}/information — EmployeeInformationResponse.
// Only `socialSecurityData` is read; remuneration/vacation/qualifications
// are stripped. `socialSecurityData` must be present: a response without
// it proves nothing about existing insurance entries.
export const employeeInformationResponseSchema = z.object({
  socialSecurityData: socialInsuranceDataSchema,
});
