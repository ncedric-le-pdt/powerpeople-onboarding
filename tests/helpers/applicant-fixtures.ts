import type { SupabaseClient } from "@supabase/supabase-js";
import {
  generateResumeToken,
  generateResumeTokenId,
  hashResumeToken,
} from "@/lib/applicants/tokens";
import type { Branch } from "@/lib/data/branches";
import { generateSyntheticApplicantEmail, type TestApplicantTracker } from "./test-data";
import { expectRpcSuccess } from "./rpc";
import { tinyPngFixture, uploadTinyFixture } from "./storage";

export type CreatedApplicant = {
  applicantId: string;
  email: string;
  resumeTokenId: string;
  resumeToken: string;
};

/**
 * Creates one synthetic applicant through the real create_applicant_session
 * RPC — never a direct INSERT — exactly like /start does. Uses the
 * production token helpers (lib/applicants/tokens.ts, confirmed
 * importable without server-only) so the hash/id shapes tested here are
 * identical to what the real Server Action generates.
 */
export async function createSyntheticApplicant(
  client: SupabaseClient,
  overrides?: { email?: string; phone?: string },
): Promise<CreatedApplicant> {
  const email = overrides?.email ?? generateSyntheticApplicantEmail();
  const phone = overrides?.phone ?? "+49 151 00000000";
  const resumeToken = generateResumeToken();
  const resumeTokenId = generateResumeTokenId();
  const resumeTokenHash = hashResumeToken(resumeToken);

  const result = await client.rpc("create_applicant_session", {
    p_email: email,
    p_phone: phone,
    p_resume_token_hash: resumeTokenHash,
    p_resume_token_id: resumeTokenId,
  });
  const applicantId = expectRpcSuccess(result) as string;

  return { applicantId, email, resumeTokenId, resumeToken };
}

export type PersonalDataOverrides = Partial<{
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  placeOfBirth: string | null;
  countryOfBirth: string | null;
  nationality: string;
  salutation: string | null;
  gender: string | null;
  maritalStatus: string | null;
  branch: Branch;
}>;

const DEFAULT_EU_PERSONAL_DATA: Required<PersonalDataOverrides> = {
  firstName: "Anaïs",
  lastName: "Testperson",
  dateOfBirth: "1990-05-15",
  placeOfBirth: "Berlin",
  countryOfBirth: "Deutschland",
  nationality: "Deutschland",
  salutation: "Herr",
  gender: "Männlich",
  maritalStatus: "Ledig",
  branch: "Mannheim",
};

export async function saveValidPersonalData(
  client: SupabaseClient,
  applicantId: string,
  overrides: PersonalDataOverrides = {},
) {
  const values = { ...DEFAULT_EU_PERSONAL_DATA, ...overrides };
  return client.rpc("update_personal_data", {
    p_applicant_id: applicantId,
    p_first_name: values.firstName,
    p_last_name: values.lastName,
    p_date_of_birth: values.dateOfBirth,
    p_place_of_birth: values.placeOfBirth,
    p_country_of_birth: values.countryOfBirth,
    p_nationality: values.nationality,
    p_salutation: values.salutation,
    p_gender: values.gender,
    p_marital_status: values.maritalStatus,
    p_branch: values.branch,
  });
}

export type AddressOverrides = Partial<{
  street: string;
  houseNumber: string;
  addressAddition: string | null;
  postalCode: string;
  city: string;
  country: string;
  contactPhone: string;
}>;

const DEFAULT_ADDRESS: Required<AddressOverrides> = {
  street: "Musterstraße",
  houseNumber: "12a",
  addressAddition: null,
  postalCode: "10115",
  city: "Berlin",
  country: "Deutschland",
  contactPhone: "+49 151 23456789",
};

export async function saveValidAddress(
  client: SupabaseClient,
  applicantId: string,
  overrides: AddressOverrides = {},
) {
  const values = { ...DEFAULT_ADDRESS, ...overrides };
  return client.rpc("update_address", {
    p_applicant_id: applicantId,
    p_street: values.street,
    p_house_number: values.houseNumber,
    p_address_addition: values.addressAddition,
    p_postal_code: values.postalCode,
    p_city: values.city,
    p_country: values.country,
    p_contact_phone: values.contactPhone,
  });
}

export type EmploymentOverrides = Partial<{
  currentStatus: string;
  otherCurrentStatus: string | null;
  desiredStartDate: string | null;
  hasSecondaryEmployment: boolean;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  apprenticeshipCompanyName: string | null;
}>;

const DEFAULT_EMPLOYMENT: Required<EmploymentOverrides> = {
  currentStatus: "employed",
  otherCurrentStatus: null,
  desiredStartDate: null,
  hasSecondaryEmployment: false,
  secondaryEmploymentType: null,
  secondaryEmploymentOther: null,
  apprenticeshipCompanyName: null,
};

export async function saveValidEmployment(
  client: SupabaseClient,
  applicantId: string,
  overrides: EmploymentOverrides = {},
) {
  const values = { ...DEFAULT_EMPLOYMENT, ...overrides };
  return client.rpc("update_employment", {
    p_applicant_id: applicantId,
    p_current_status: values.currentStatus,
    p_other_current_status: values.otherCurrentStatus,
    p_desired_start_date: values.desiredStartDate,
    p_has_secondary_employment: values.hasSecondaryEmployment,
    p_secondary_employment_type: values.secondaryEmploymentType,
    p_secondary_employment_other: values.secondaryEmploymentOther,
    p_apprenticeship_company_name: values.apprenticeshipCompanyName,
  });
}

/**
 * Europe/Berlin civil date of "now", computed independently of the database
 * (Intl) so integration tests can cross-check the SQL implementation.
 */
export function berlinTodayForTest(now: Date = new Date()): { iso: string; year: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return { iso: `${get("year")}-${get("month")}-${get("day")}`, year: Number(get("year")) };
}

export type EmploymentV2Overrides = EmploymentOverrides &
  Partial<{
    currentEmployerName: string | null;
    // Employer of the Nebenbeschäftigung. Left undefined it defaults to a
    // valid name whenever a typed secondary employment is saved.
    secondaryEmployerName: string | null;
    currentEmploymentType: string | null;
    hadTempAgencyEmployment18m: boolean | null;
    priorAgencyEmployerName: string | null;
    priorAgencyFrom: string | null;
    priorAgencyTo: string | null;
    priorAgencyClientName: string | null;
    hadShortTermEmploymentThisYear: boolean | null;
    shortTermEmploymentDays: number | null;
    shortTermEmploymentYear: number | null;
    // The new application states that the applicant answered the revised Nebenbeschäftigung question; the
    // default (true) is what the current application sends. null = an older application build (parameter omitted).
    secondaryQuestionConfirmed: boolean | null;
  }>;

const DEFAULT_EMPLOYMENT_V2 = {
  currentEmployerName: "Beispiel GmbH" as string | null,
  currentEmploymentType: "full_time" as string | null,
  hadTempAgencyEmployment18m: false as boolean | null,
  priorAgencyEmployerName: null as string | null,
  priorAgencyFrom: null as string | null,
  priorAgencyTo: null as string | null,
  priorAgencyClientName: null as string | null,
  hadShortTermEmploymentThisYear: false as boolean | null,
  shortTermEmploymentDays: null as number | null,
  // Resolved at call time (the current Berlin calendar year), never frozen.
  shortTermEmploymentYear: undefined as number | null | undefined,
  secondaryQuestionConfirmed: true as boolean | null,
};

/** update_employment_v2 with valid defaults (Hauptbeschäftigung, Vollzeit, no prior agency, no short-term). */
export async function saveValidEmploymentV2(
  client: SupabaseClient,
  applicantId: string,
  overrides: EmploymentV2Overrides = {},
) {
  const values = { ...DEFAULT_EMPLOYMENT, ...DEFAULT_EMPLOYMENT_V2, ...overrides };
  const secondaryEmployerName =
    "secondaryEmployerName" in overrides
      ? overrides.secondaryEmployerName
      : values.hasSecondaryEmployment && values.secondaryEmploymentType
        ? "Nebenarbeitgeber GmbH"
        : null;
  const year =
    values.shortTermEmploymentYear === undefined ? berlinTodayForTest().year : values.shortTermEmploymentYear;
  return client.rpc("update_employment_v2", {
    p_applicant_id: applicantId,
    p_current_status: values.currentStatus,
    p_other_current_status: values.otherCurrentStatus,
    p_desired_start_date: values.desiredStartDate,
    p_has_secondary_employment: values.hasSecondaryEmployment,
    p_secondary_employment_type: values.secondaryEmploymentType,
    p_secondary_employment_other: values.secondaryEmploymentOther,
    p_apprenticeship_company_name: values.apprenticeshipCompanyName,
    p_current_employer_name: values.currentEmployerName,
    p_current_employment_type: values.currentEmploymentType,
    p_had_temp_agency_employment_18m: values.hadTempAgencyEmployment18m,
    p_prior_agency_employer_name: values.priorAgencyEmployerName,
    p_prior_agency_from: values.priorAgencyFrom,
    p_prior_agency_to: values.priorAgencyTo,
    p_prior_agency_client_name: values.priorAgencyClientName,
    p_had_short_term_employment_this_year: values.hadShortTermEmploymentThisYear,
    p_short_term_employment_days: values.shortTermEmploymentDays,
    p_short_term_employment_year: year,
    p_secondary_employer_name: secondaryEmployerName,
    p_secondary_question_confirmed: values.secondaryQuestionConfirmed,
  });
}

export type BankDetailsOverrides = Partial<{
  accountHolder: string;
  iban: string;
  taxId: string | null;
  /** null = leave the question unanswered (the RPC keeps a stored answer; a fresh row stays NULL). */
  taxIdProvidedToOtherEmployer: boolean | null;
  socialSecurityNumber: string | null;
}>;

const DEFAULT_BANK_DETAILS: Required<BankDetailsOverrides> = {
  accountHolder: "Max Mustermann",
  iban: "DE89370400440532013000",
  taxId: null,
  taxIdProvidedToOtherEmployer: false,
  socialSecurityNumber: null,
};

export async function saveValidBankDetails(
  client: SupabaseClient,
  applicantId: string,
  overrides: BankDetailsOverrides = {},
) {
  const values = { ...DEFAULT_BANK_DETAILS, ...overrides };
  return client.rpc("update_bank_details", {
    p_applicant_id: applicantId,
    p_account_holder: values.accountHolder,
    p_iban: values.iban,
    p_tax_id: values.taxId,
    p_tax_id_provided_to_other_employer: values.taxIdProvidedToOtherEmployer,
    p_social_security_number: values.socialSecurityNumber,
  });
}

export type AdditionalInfoOverrides = Partial<{
  insuranceType: string;
  insuranceStatus: string;
  providerName: string;
  residencePermitValidUntil: string | null;
  workPermitValidUntil: string | null;
}>;

const DEFAULT_ADDITIONAL_INFO: Required<AdditionalInfoOverrides> = {
  insuranceType: "gesetzlich",
  insuranceStatus: "self",
  providerName: "AOK",
  residencePermitValidUntil: null,
  workPermitValidUntil: null,
};

export async function saveValidAdditionalInfo(
  client: SupabaseClient,
  applicantId: string,
  overrides: AdditionalInfoOverrides = {},
) {
  const values = { ...DEFAULT_ADDITIONAL_INFO, ...overrides };
  return client.rpc("update_additional_info", {
    p_applicant_id: applicantId,
    p_insurance_type: values.insuranceType,
    p_insurance_status: values.insuranceStatus,
    p_provider_name: values.providerName,
    p_residence_permit_valid_until: values.residencePermitValidUntil,
    p_work_permit_valid_until: values.workPermitValidUntil,
  });
}

/**
 * Fills out every step RPC in order for a complete EU (Deutschland)
 * applicant, exactly like the real wizard would, then seeds document
 * requirements. Each step call is asserted to succeed — a failure here
 * means the fixture itself is broken, not the test using it, so it
 * throws immediately via expectRpcSuccess rather than deferring the
 * failure to a confusing downstream assertion. Every field is set
 * through a real RPC — no direct SQL writes.
 *
 * Employment is saved through the OLD update_employment by default (a
 * pre-T2 applicant: every T2 column NULL — several T1/T2 tests rely on
 * exactly that). Pass `{ employmentV2: true }` for an applicant who
 * answered the T2 questionnaire (update_employment_v2), e.g. an E2E spec
 * that submits through the Review UI, which blocks Absenden for
 * in-progress applicants with incomplete T2 answers.
 */
export type CompleteProfileOptions = { employmentV2?: boolean };

async function saveCompleteEmployment(
  client: SupabaseClient,
  applicantId: string,
  options: CompleteProfileOptions,
) {
  return options.employmentV2
    ? saveValidEmploymentV2(client, applicantId, { desiredStartDate: "2027-01-01" })
    : saveValidEmployment(client, applicantId, { desiredStartDate: "2027-01-01" });
}

export async function completeEuApplicantProfile(
  client: SupabaseClient,
  applicantId: string,
  options: CompleteProfileOptions = {},
): Promise<void> {
  expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Deutschland" }));
  expectRpcSuccess(await saveValidAddress(client, applicantId));
  expectRpcSuccess(await saveCompleteEmployment(client, applicantId, options));
  expectRpcSuccess(await saveValidBankDetails(client, applicantId));
  expectRpcSuccess(await saveValidAdditionalInfo(client, applicantId));
  expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}

/**
 * Ticket T11 — the upload half of satisfying the required-document gate
 * (applicant_required_documents_verified). Uploads+confirms the tiny PNG
 * fixture for every is_required=true requirement currently seeded for
 * this applicant, via the real prepare_document_upload/
 * confirm_document_upload RPCs — never a direct SQL write. MUST be
 * called while the applicant is still status='in_progress' (both RPCs
 * reject with "applicant is not in progress" otherwise) — i.e. before
 * submit_applicant_onboarding, exactly like every other document-upload
 * fixture in this project.
 *
 * Storage paths are tracked on the caller's own tracker so
 * TestApplicantTracker.cleanup() removes them exactly like every other
 * document fixture (see office-document-review.test.ts's own
 * applicantWithUploadedDocument). Returns each created document id
 * alongside its document_type, for a caller that needs to office-verify
 * them later (see officeVerifyDocumentsForTest below) — e.g. after an
 * intervening missing_info_requested/supplied transition.
 */
export async function uploadRequiredDocumentsForTest(
  client: SupabaseClient,
  applicantId: string,
  tracker: TestApplicantTracker,
): Promise<{ documentId: string; documentType: string }[]> {
  const { data: requiredRequirements, error } = await client
    .from("applicant_document_requirements")
    .select("id, document_type")
    .eq("applicant_id", applicantId)
    .eq("is_required", true);

  if (error) {
    throw new Error(`uploadRequiredDocumentsForTest: failed to load required requirements: ${error.message}`);
  }

  const uploaded: { documentId: string; documentType: string }[] = [];

  for (const requirement of requiredRequirements ?? []) {
    const fixture = tinyPngFixture();
    const prep = expectRpcSuccess(
      await client.rpc("prepare_document_upload", {
        p_applicant_id: applicantId,
        p_requirement_id: requirement.id,
        p_original_filename: fixture.filename,
        p_mime_type: fixture.mimeType,
        p_file_size: fixture.fileSize,
        p_replaced_document_id: null,
      }),
    )[0] as { document_id: string; storage_path: string };

    await uploadTinyFixture(client, prep.storage_path);
    tracker.trackStoragePath(prep.storage_path);

    expectRpcSuccess(
      await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id }),
    );

    uploaded.push({ documentId: prep.document_id, documentType: requirement.document_type });
  }

  return uploaded;
}

/**
 * Uploads+confirms the tiny PNG fixture for ONE specific document type of
 * an applicant that is still status='in_progress' (any requirement, required
 * or optional), via the real prepare_document_upload/confirm_document_upload
 * RPCs. Returns the created document id. The requirement must already be
 * seeded (completeEuApplicantProfile / completeNonEuApplicantProfile).
 */
export async function uploadDocumentOfTypeForTest(
  client: SupabaseClient,
  applicantId: string,
  documentType: string,
  tracker: TestApplicantTracker,
): Promise<string> {
  const { data: requirement, error } = await client
    .from("applicant_document_requirements")
    .select("id")
    .eq("applicant_id", applicantId)
    .eq("document_type", documentType)
    .single();

  if (error || !requirement) {
    throw new Error(`uploadDocumentOfTypeForTest: no ${documentType} requirement seeded for this applicant`);
  }

  const fixture = tinyPngFixture();
  const prep = expectRpcSuccess(
    await client.rpc("prepare_document_upload", {
      p_applicant_id: applicantId,
      p_requirement_id: requirement.id,
      p_original_filename: fixture.filename,
      p_mime_type: fixture.mimeType,
      p_file_size: fixture.fileSize,
      p_replaced_document_id: null,
    }),
  )[0] as { document_id: string; storage_path: string };

  await uploadTinyFixture(client, prep.storage_path);
  tracker.trackStoragePath(prep.storage_path);

  expectRpcSuccess(await client.rpc("confirm_document_upload", { p_applicant_id: applicantId, p_document_id: prep.document_id }));
  return prep.document_id;
}

/**
 * Ticket T11 — the office-side half: verifies each given document via
 * the real office_verify_applicant_document RPC. Unlike upload/confirm,
 * this RPC has no applicant-status restriction — it may run before or
 * after submit_applicant_onboarding, and before or after any workflow
 * transition.
 */
export async function officeVerifyDocumentsForTest(
  client: SupabaseClient,
  applicantId: string,
  documentIds: string[],
  officeUserId: string,
  officeBranch: string = "Mannheim",
): Promise<void> {
  for (const documentId of documentIds) {
    expectRpcSuccess(
      await client.rpc("office_verify_applicant_document", {
        p_applicant_id: applicantId,
        p_document_id: documentId,
        p_office_user_id: officeUserId,
        p_office_branch: officeBranch,
      }),
    );
  }
}

/**
 * Ticket T11 — convenience wrapper for the common case: upload, confirm,
 * AND office-verify every required document in one call. MUST be called
 * while the applicant is still status='in_progress' (see
 * uploadRequiredDocumentsForTest) — a caller needing to verify documents
 * AFTER submission (e.g. after an intervening workflow transition) must
 * instead call uploadRequiredDocumentsForTest pre-submission and
 * officeVerifyDocumentsForTest afterward, separately.
 */
export async function verifyRequiredDocumentsForTest(
  client: SupabaseClient,
  applicantId: string,
  officeUserId: string,
  tracker: TestApplicantTracker,
  officeBranch: string = "Mannheim",
): Promise<void> {
  const uploaded = await uploadRequiredDocumentsForTest(client, applicantId, tracker);
  await officeVerifyDocumentsForTest(
    client,
    applicantId,
    uploaded.map((doc) => doc.documentId),
    officeUserId,
    officeBranch,
  );
}

/**
 * Same as completeEuApplicantProfile, but for a non-EU (Kamerun)
 * applicant. Residence/work permit dates are optional and non-blocking
 * (UX refinement ticket, Change 3) — defaulting both to null exercises
 * the common "submitted without either permit date" path.
 */
export async function completeNonEuApplicantProfile(
  client: SupabaseClient,
  applicantId: string,
  permits: { residencePermitValidUntil: string | null; workPermitValidUntil: string | null } = {
    residencePermitValidUntil: null,
    workPermitValidUntil: null,
  },
  options: CompleteProfileOptions = {},
): Promise<void> {
  expectRpcSuccess(await saveValidPersonalData(client, applicantId, { nationality: "Kamerun" }));
  expectRpcSuccess(await saveValidAddress(client, applicantId));
  expectRpcSuccess(await saveCompleteEmployment(client, applicantId, options));
  expectRpcSuccess(await saveValidBankDetails(client, applicantId));
  expectRpcSuccess(
    await saveValidAdditionalInfo(client, applicantId, {
      residencePermitValidUntil: permits.residencePermitValidUntil,
      workPermitValidUntil: permits.workPermitValidUntil,
    }),
  );
  expectRpcSuccess(await client.rpc("seed_applicant_document_requirements", { p_applicant_id: applicantId }));
}
