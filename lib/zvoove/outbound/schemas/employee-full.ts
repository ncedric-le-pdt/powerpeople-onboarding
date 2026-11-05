import { z } from "zod";
import { zvooveMaritalStatusSchema } from "./person-enums";

// Broad, preservation-capable read schema for EmployeeV5Response
// (Ticket T9.2) — the employee-side counterpart to candidate-full.ts.
// Deliberately separate from lib/zvoove/schemas/employee.ts, which stays
// scoped to its own narrow purpose. Only fields that UpdateEmployeeV3Request
// actually accepts are modeled here (confirmed exhaustively against the
// OpenAPI contract) — workPermitDate, privacySettings, disabilities,
// sourceOfSupply, mobility, and idDocument do not exist anywhere in the
// employee update contract and are correctly absent from this schema too.

const addressSchema = z.object({
  // Response-only, never read, preserved or sent. Live employee reads can
  // return it as a number or (as candidates do) a digit-only string; either
  // is accepted, since a type difference in an unused field must not block
  // identity resolution.
  addressId: z.union([z.number().int(), z.string().regex(/^[0-9]+$/)]).nullable().optional(),
  street: z.string().nullable().optional(),
  streetNumber: z.string().nullable().optional(),
  zipCode: z.string().nullable().optional(),
  streetAddress: z.string().nullable().optional(),
  cityName: z.string().nullable().optional(),
  countryCode: z.string().nullable().optional(),
  phone1: z.string().nullable().optional(),
  phone2: z.string().nullable().optional(),
  postalLicensePlate: z.string().nullable().optional(),
});

export const zvooveEmployeeFullSchema = z.object({
  id: z.number().int(),
  officeId: z.number().int(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  gender: z.string().nullable().optional(),
  candidateGuid: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  citizenshipCountryCode: z.string().nullable().optional(),
  birthCountryCode: z.string().nullable().optional(),
  jobName: z.string().nullable().optional(),
  // Closed MaritalStatus enum per the contract; null is observed live
  // (a record with no Familienstand set returns maritalStatus: null).
  maritalStatus: zvooveMaritalStatusSchema.nullable().optional(),
  birthName: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  letterSalutation: z.string().nullable().optional(),
  salutation: z.string().nullable().optional(),
  dispatcherId: z.string().nullable().optional(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
  entryDate: z.string().nullable().optional(),
  endTrialPeriod: z.string().nullable().optional(),
  unlimitedResidencePermit: z.boolean().nullable().optional(),
  email: z.string().nullable().optional(),
  iban: z.string().nullable().optional(),
  birthDate: z.string().nullable().optional(),
  birthPlace: z.string().nullable().optional(),
  address: addressSchema.nullable().optional(),
  // userId / dataProtectionConsentValidUntil are intentionally NOT
  // modeled here — never read, never preserved, never sent (both
  // authoritatively confirmed safe to omit — see employee-mapping.ts).
});

export type ZvooveEmployeeFull = z.infer<typeof zvooveEmployeeFullSchema>;
