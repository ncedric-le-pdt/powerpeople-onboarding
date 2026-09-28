import { z } from "zod";
import { zvooveIso2CodeSchema } from "./iso2-code";
import { zvooveMaritalStatusSchema } from "./person-enums";

// Strict request schema for UpdateEmployeeV3Request (PUT
// /temp-staffing-de/v3/employees/{id}), verified exhaustively against
// the real OpenAPI contract: exactly these 26 properties exist,
// additionalProperties=false, required=[firstName, gender, lastName,
// officeId, unlimitedResidencePermit]. workPermitDate does not exist on
// this contract and must never be sent. userId and
// dataProtectionConsentValidUntil are deliberately NOT properties of
// this schema — both must never be constructed into a request object
// (see employee-mapping.ts).

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const isoDate = z.string().regex(isoDatePattern);

const personAddressRequestSchema = z
  .object({
    zipCode: z.string().max(10).nullable().optional(),
    streetAddress: z.string().max(42).nullable().optional(),
    cityName: z.string().max(40).nullable().optional(),
    countryCode: zvooveIso2CodeSchema.optional(),
    phone1: z.string().nullable().optional(),
    phone2: z.string().nullable().optional(),
    postalLicensePlate: z.string().max(3).nullable().optional(),
  })
  .strict();

export const updateEmployeeV3RequestSchema = z
  .object({
    officeId: z.number().int(),
    firstName: z.string(),
    lastName: z.string(),
    gender: z.enum(["Male", "Female", "Diverse", "Indefinite"]),
    unlimitedResidencePermit: z.boolean(),
    candidateGuid: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    citizenshipCountryCode: zvooveIso2CodeSchema.optional(),
    birthCountryCode: zvooveIso2CodeSchema.optional(),
    jobName: z.string().nullable().optional(),
    maritalStatus: zvooveMaritalStatusSchema.optional(),
    birthName: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    letterSalutation: z.string().nullable().optional(),
    salutation: z.string().nullable().optional(),
    dispatcherId: z.string().nullable().optional(),
    externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
    entryDate: isoDate.nullable().optional(),
    endTrialPeriod: isoDate.nullable().optional(),
    email: z.string().nullable().optional(),
    iban: z.string().nullable().optional(),
    birthDate: isoDate.nullable().optional(),
    birthPlace: z.string().nullable().optional(),
    address: personAddressRequestSchema.optional(),
  })
  .strict();

export type UpdateEmployeeV3Request = z.infer<typeof updateEmployeeV3RequestSchema>;
