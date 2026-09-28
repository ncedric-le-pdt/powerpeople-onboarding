import { z } from "zod";
import { zvooveIso2CodeSchema } from "./iso2-code";
import { zvooveMaritalStatusSchema } from "./person-enums";

// Strict request schema for UpdateCandidateV5Request (PUT
// /temp-staffing-de/v5/candidates/{id}), verified exhaustively against
// the real OpenAPI contract: exactly these 39 properties exist,
// additionalProperties=false, no required array — every property is
// individually optional, but no property outside this exact set may
// ever be present. `.strict()` enforces the "no property outside this
// set" half; every field being `.optional()` (not `.nullable()` at the
// object-property level, matching the contract's own bare-$ref/no-null
// shape for the nested structures) enforces the other half — a field
// with nothing to say is simply omitted from the constructed request,
// never sent as an explicit null (the one documented exception being
// the top-level `address` object itself, whose own null semantics are
// handled explicitly in candidate-mapping.ts, never through this
// schema's own typing).
//
// userId is deliberately NOT a property of this schema — it must never
// be constructed into a request object at all (see candidate-mapping.ts).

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

const idDbIdPairSchema = z
  .object({
    id: z.number().int(),
    dbId: z.number().int(),
  })
  .strict();

const candidateIdDocumentRequestSchema = z
  .object({
    number: z.string().nullable().optional(),
    issueDate: isoDate.nullable().optional(),
    issuer: z.string().nullable().optional(),
    validUntil: isoDate.nullable().optional(),
  })
  .strict();

const updateDisabilitiesV2RequestSchema = z
  .object({
    validFrom: isoDate,
    validTo: isoDate.nullable().optional(),
    walkingDisability: z.boolean(),
    visualImpairment: z.boolean(),
    hearingImpairment: z.boolean(),
    degreeOfDisability: z.number().int().nullable().optional(),
    disabilityEmploymentQuota: z.number().nullable().optional(),
    severelyDisabled: z.boolean(),
    certificateValidFrom: isoDate.nullable().optional(),
    certificateValidTo: isoDate.nullable().optional(),
    certificateId: z.string().nullable().optional(),
    issuingAuthority: z.string().nullable().optional(),
    placeOfAuthority: z.string().nullable().optional(),
  })
  .strict();

// validTo is required + non-nullable here — this exact asymmetry against
// the response's nullable validTo is why an item with a null validTo on
// GET can never be losslessly represented and drives the whole-property
// omission rule in candidate-mapping.ts.
const updatePrivacySettingsItemSchema = z
  .object({
    id: z.number().int().nullable().optional(),
    dbId: z.number().int().nullable().optional(),
    consent: z.boolean().nullable().optional(),
    validTo: isoDate,
    operatorId: z.string().nullable().optional(),
  })
  .strict();

export const updateCandidateV5RequestSchema = z
  .object({
    officeId: z.number().int().optional(),
    firstName: z.string().optional(),
    middleName: z.string().nullable().optional(),
    lastName: z.string().optional(),
    gender: z.enum(["Male", "Female", "Diverse", "Indefinite"]).optional(),
    candidateGuid: z.string().nullable().optional(),
    dispatcherId: z.string().nullable().optional(),
    citizenshipCountryCode: zvooveIso2CodeSchema.optional(),
    birthCountryCode: zvooveIso2CodeSchema.optional(),
    jobName: z.string().nullable().optional(),
    maritalStatus: zvooveMaritalStatusSchema.optional(),
    birthName: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    letterSalutation: z.string().nullable().optional(),
    salutation: z.string().nullable().optional(),
    noticePeriod: z.string().nullable().optional(),
    externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
    entryDate: isoDate.nullable().optional(),
    exitDate: isoDate.nullable().optional(),
    endTrialPeriod: isoDate.nullable().optional(),
    applicationDate: isoDate.nullable().optional(),
    expectedSalary: z.number().nullable().optional(),
    desiredMaxTravelDistance: z.number().int().nullable().optional(),
    unlimitedResidencePermit: z.boolean().nullable().optional(),
    appliedAs: z.string().nullable().optional(),
    bankKey: z.string().nullable().optional(),
    preferredLanguage: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    iban: z.string().nullable().optional(),
    birthDate: isoDate.nullable().optional(),
    birthPlace: z.string().nullable().optional(),
    workPermitDate: isoDate.nullable().optional(),
    careerHistory: z.string().nullable().optional(),
    address: personAddressRequestSchema.optional(),
    sourceOfSupply: idDbIdPairSchema.optional(),
    mobility: idDbIdPairSchema.optional(),
    idDocument: candidateIdDocumentRequestSchema.optional(),
    disabilities: updateDisabilitiesV2RequestSchema.optional(),
    privacySettings: z.array(updatePrivacySettingsItemSchema).optional(),
  })
  .strict();

export type UpdateCandidateV5Request = z.infer<typeof updateCandidateV5RequestSchema>;
