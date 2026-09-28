import { z } from "zod";
import { zvooveMaritalStatusSchema } from "./person-enums";

// Broad, preservation-capable read schema for CandidateDetailsV3Response
// (Ticket T9.2). Deliberately separate from lib/zvoove/schemas/candidate.ts,
// which stays scoped to its own narrow inbound-import purpose (that
// schema's own header comment forbids reuse here). This schema exists
// solely to feed the export preservation mapper — every field the real
// UpdateCandidateV5Request contract accepts must have a corresponding,
// permissively-typed field here, or that field can never be preserved
// during export.
//
// Nullability/optionality throughout is deliberately generous
// (`.nullable().optional()`) — this is a READ schema. The exact OpenAPI
// contract confirms most scalar fields as `["string", "null"]` with no
// `required` array, so treating every non-identity field as optional and
// nullable matches the verified contract rather than guessing narrower.
// `.passthrough()` is never used — an unmodeled field is simply never
// preserved, which is a safe (if incomplete) failure mode, not a silent
// leak into the PUT body.

const addressSchema = z.object({
  // Response-only, and structurally excluded from buildAddressRequest's
  // ExistingAddressForBuild type (canonicalize.ts) — never read, never
  // preserved, never sent on the candidate PUT. Modeled as a digit-only
  // string, not number().int(): a live read-only sample of 4 real
  // candidate resources across two different offices (Ticket T10.2)
  // returned addressId as a non-empty digit-only string in every case,
  // which the original number() assumption did not account for. No
  // fixed length is enforced — four samples happening to share a length
  // is not evidence that every valid addressId must.
  addressId: z.string().regex(/^[0-9]+$/).nullable().optional(),
  zipCode: z.string().nullable().optional(),
  streetAddress: z.string().nullable().optional(),
  cityName: z.string().nullable().optional(),
  countryCode: z.string().nullable().optional(),
  phone1: z.string().nullable().optional(),
  phone2: z.string().nullable().optional(),
  postalLicensePlate: z.string().nullable().optional(),
});

const idDbIdPairSchema = z.object({
  id: z.number().int(),
  dbId: z.number().int(),
});

const idDocumentSchema = z.object({
  number: z.string().nullable().optional(),
  issueDate: z.string().nullable().optional(),
  issuer: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
});

const disabilitiesSchema = z.object({
  validFrom: z.string().nullable().optional(),
  validTo: z.string().nullable().optional(),
  walkingDisability: z.boolean().nullable().optional(),
  visualImpairment: z.boolean().nullable().optional(),
  hearingImpairment: z.boolean().nullable().optional(),
  degreeOfDisability: z.number().int().nullable().optional(),
  disabilityEmploymentQuota: z.number().nullable().optional(),
  severelyDisabled: z.boolean().nullable().optional(),
  certificateValidFrom: z.string().nullable().optional(),
  certificateValidTo: z.string().nullable().optional(),
  certificateId: z.string().nullable().optional(),
  issuingAuthority: z.string().nullable().optional(),
  placeOfAuthority: z.string().nullable().optional(),
});

// PrivacySettingsV3ItemResponse: id/dbId are non-nullable ints on the
// response (confirmed from the OpenAPI contract), validTo is nullable —
// this exact nullability is what makes the field unrepresentable on the
// update contract's own UpdatePrivacySettingsItem (non-nullable validTo),
// driving the all-or-nothing omission rule in candidate-mapping.ts.
const privacySettingsItemSchema = z.object({
  id: z.number().int(),
  dbId: z.number().int(),
  validTo: z.string().nullable().optional(),
  consent: z.boolean().nullable().optional(),
  operatorId: z.string().nullable().optional(),
});

export const zvooveCandidateFullSchema = z.object({
  id: z.number().int(),
  officeId: z.number().int(),
  firstName: z.string(),
  middleName: z.string().nullable().optional(),
  lastName: z.string(),
  // Required + non-nullable on the real contract — CandidateDetailsV3Response.required
  // includes "gender", and its type is the closed Gender enum, not an
  // arbitrary string. A response missing/nulling this now fails broad
  // validation rather than silently passing through.
  gender: z.enum(["Male", "Female", "Diverse", "Indefinite"]),
  candidateGuid: z.string().nullable().optional(),
  dispatcherId: z.string().nullable().optional(),
  citizenshipCountryCode: z.string().nullable().optional(),
  birthCountryCode: z.string().nullable().optional(),
  jobName: z.string().nullable().optional(),
  // Closed MaritalStatus enum per the contract; null is observed live
  // (a candidate with no Familienstand set returns maritalStatus: null).
  maritalStatus: zvooveMaritalStatusSchema.nullable().optional(),
  birthName: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  letterSalutation: z.string().nullable().optional(),
  salutation: z.string().nullable().optional(),
  noticePeriod: z.string().nullable().optional(),
  externalPayrollEmployeeNumber: z.number().int().nullable().optional(),
  entryDate: z.string().nullable().optional(),
  exitDate: z.string().nullable().optional(),
  endTrialPeriod: z.string().nullable().optional(),
  applicationDate: z.string().nullable().optional(),
  expectedSalary: z.number().nullable().optional(),
  desiredMaxTravelDistance: z.number().int().nullable().optional(),
  unlimitedResidencePermit: z.boolean().nullable().optional(),
  appliedAs: z.string().nullable().optional(),
  bankKey: z.string().nullable().optional(),
  preferredLanguage: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  iban: z.string().nullable().optional(),
  birthDate: z.string().nullable().optional(),
  birthPlace: z.string().nullable().optional(),
  workPermitDate: z.string().nullable().optional(),
  careerHistory: z.string().nullable().optional(),
  address: addressSchema.nullable().optional(),
  sourceOfSupply: idDbIdPairSchema.nullable().optional(),
  mobility: idDbIdPairSchema.nullable().optional(),
  idDocument: idDocumentSchema.nullable().optional(),
  disabilities: disabilitiesSchema.nullable().optional(),
  privacySettings: z.array(privacySettingsItemSchema).nullable().optional(),
  // userId is intentionally NOT modeled here — never read, never
  // preserved, never sent (see candidate-mapping.ts's own comment on
  // why omission is the authoritatively-confirmed safe behavior).
});

export type ZvooveCandidateFull = z.infer<typeof zvooveCandidateFullSchema>;
