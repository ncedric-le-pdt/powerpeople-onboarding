import "server-only";
import { toDocumentSide } from "@/lib/onboarding/document-sides";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadNotAttendedStates } from "@/lib/office/not-attended-service";
import { getArchiveState } from "@/lib/office/archive-service";
import { loadOperationalStates, operationalStateOrDefault } from "@/lib/office/operational-outcome-service";
import { listNotRequiredRequirementIds } from "@/lib/office/document-not-required-service";
import type { Branch } from "@/lib/data/branches";
import { EMPTY_STORED_BANK_IDENTIFICATION, type StoredBankIdentification } from "@/lib/bank/types";
import { toStoredBankIdentification, type BankIdentificationRow } from "@/lib/bank/stored";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  deriveApplicableDocumentRequirements,
  isActiveDocumentType,
} from "@/lib/onboarding/document-requirements";
import type {
  OfficeApplicantCurrentStatus,
  OfficeApplicantStatus,
} from "@/lib/office/applicants-list-service";

export type OfficeApplicantCurrentEmploymentType = "full_time" | "part_time";

const GENERIC_ERROR_MESSAGE = "Failed to load office applicant detail";

export type OfficeApplicantDocumentStatus = "pending_upload" | "uploaded" | "verified" | "rejected";

export type OfficeApplicantDocumentItem = {
  requirementId: string;
  documentType: string;
  isRequired: boolean;
  documentId: string | null;
  status: OfficeApplicantDocumentStatus | null;
  originalFilename: string | null;
  uploadedAt: string | null;
  rejectionReason: string | null;
  /** Front/back of a permit document; null for every other type and for files uploaded without a side. */
  side?: "front" | "back" | null;
  /** Office marked this requirement "Nicht erforderlich": no reminders, document (if any) untouched. */
  notRequired?: boolean;
};

export type OfficeApplicantDetail = {
  applicantId: string;
  status: OfficeApplicantStatus;
  currentStep: number;
  lastActivityAt: string | null;
  createdAt: string;
  submittedAt: string | null;
  completedAt: string | null;

  firstName: string | null;
  lastName: string | null;
  dateOfBirth: string | null;
  placeOfBirth: string | null;
  countryOfBirth: string | null;
  nationality: string | null;
  salutation: string | null;
  gender: string | null;
  maritalStatus: string | null;

  email: string;
  contactPhone: string | null;
  street: string | null;
  houseNumber: string | null;
  addressAddition: string | null;
  postalCode: string | null;
  city: string | null;
  country: string | null;

  currentStatus: OfficeApplicantCurrentStatus | null;
  otherCurrentStatus: string | null;
  preferredEmploymentType: string | null;
  desiredStartDate: string | null;
  weeklyHours: string | null;
  employmentPriority: string | null;
  hasSecondaryEmployment: boolean | null;
  /** NULL = a stored Ja was given for the earlier, broader question (see displaySecondaryEmployment). */
  secondaryEmploymentConfirmedAt: string | null;
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  secondaryEmployerName: string | null;
  apprenticeshipCompanyName: string | null;
  // T1/T2 employment answers. NULL for every applicant who answered the
  // Employment step before T2 (never backfilled) — "not answered", not "no".
  currentEmployerName: string | null;
  currentEmploymentType: OfficeApplicantCurrentEmploymentType | null;
  hadTempAgencyEmployment18m: boolean | null;
  priorAgencyEmployerName: string | null;
  priorAgencyFrom: string | null;
  priorAgencyTo: string | null;
  priorAgencyClientName: string | null;
  hadShortTermEmploymentThisYear: boolean | null;
  shortTermEmploymentDays: number | null;
  /** The calendar year the short-term answer was given for — not necessarily the current year. */
  shortTermEmploymentYear: number | null;

  accountHolder: string | null;
  /**
   * IBAN and Steuer-ID are shown in full to authorized Office staff on the
   * protected applicant detail page: Office has to see exactly which number
   * is wrong before correcting it (staff Bearbeiten). Never logged. The
   * XLSX workbook still masks both (see xlsx-export-builder.ts), and the
   * Änderungsverlauf stores them masked only.
   */
  iban: string | null;
  /**
   * BANK-02: the bank identification stored for the IBAN above (bank name,
   * BIC, how and with which Bundesbank directory it was determined). All null
   * for applicants saved before BANK-02; render it through resolveBankView
   * (lib/bank/resolve.ts), never directly.
   */
  bankIdentification: StoredBankIdentification;
  taxId: string | null;
  /** true = Ja, false = Nein, null = not answered (historical rows; never Nein). */
  taxIdProvidedToOtherEmployer: boolean | null;
  /**
   * The full, unmasked value (Ticket P1-A2): authorized Office staff need
   * the actual number for HR/payroll processing until it is transferred to
   * Zvoove automatically. Rendered only by the Office applicant detail
   * page; never logged, and never added to any export (XLSX/ZIP).
   */
  socialSecurityNumber: string | null;

  insuranceType: string | null;
  insuranceStatus: string | null;
  providerName: string | null;
  isEuCitizen: boolean | null;
  residencePermitValidUntil: string | null;
  workPermitValidUntil: string | null;

  informationCorrect: boolean;
  privacyNoticeAcknowledged: boolean;
  documentAuthenticityConfirmed: boolean;
  privacyNoticeVersion: string | null;
  declarationsConfirmedAt: string | null;

  documents: OfficeApplicantDocumentItem[];
  notAttended?: boolean;
  canMarkNotAttended?: boolean;
  operationalOutcome?: "active" | "nicht_angetreten" | "manuell_erledigt";
  operationalDecidedAt?: string | null;
  canMarkNichtAngetreten?: boolean;
  canMarkManuellErledigt?: boolean;
  /** Set while the applicant is archived (Archiv); null otherwise. */
  archivedAt?: string | null;
  /** Canonical lifecycle location while archived: Archiv, Aufbewahrung or Löschprüfung. */
  lifecycleStage?: "archive" | "retention" | "deletion_review" | null;
  remainingArchiveDays?: number | null;
  archiveSource?: "auto_export" | "manual" | "auto_outcome" | null;
  archiveReason?: string | null;
};

export type OfficeApplicantDetailResult =
  | { status: "found"; detail: OfficeApplicantDetail }
  | { status: "not_found" };

export type OfficeGetApplicantDetailRpcRow = {
  applicant_id: string;
  status: OfficeApplicantStatus;
  current_step: number;
  last_activity_at: string | null;
  created_at: string;
  submitted_at: string | null;
  completed_at: string | null;

  first_name: string | null;
  last_name: string | null;
  date_of_birth: string | null;
  place_of_birth: string | null;
  country_of_birth: string | null;
  nationality: string | null;
  salutation: string | null;
  gender: string | null;
  marital_status: string | null;

  email: string;
  contact_phone: string | null;
  street: string | null;
  house_number: string | null;
  address_addition: string | null;
  postal_code: string | null;
  city: string | null;
  country: string | null;

  current_status: OfficeApplicantCurrentStatus | null;
  other_current_status: string | null;
  preferred_employment_type: string | null;
  desired_start_date: string | null;
  weekly_hours: number | string | null;
  employment_priority: string | null;
  has_secondary_employment: boolean | null;
  secondary_employment_confirmed_at: string | null;
  secondary_employment_type: string | null;
  secondary_employment_other: string | null;
  secondary_employer_name: string | null;
  apprenticeship_company_name: string | null;
  current_employer_name: string | null;
  current_employment_type: OfficeApplicantCurrentEmploymentType | null;
  had_temp_agency_employment_18m: boolean | null;
  prior_agency_employer_name: string | null;
  prior_agency_from: string | null;
  prior_agency_to: string | null;
  prior_agency_client_name: string | null;
  had_short_term_employment_this_year: boolean | null;
  short_term_employment_days: number | null;
  short_term_employment_year: number | null;

  account_holder: string | null;
  iban: string | null;
  tax_id: string | null;
  tax_id_provided_to_other_employer: boolean | null;
  social_security_number: string | null;

  insurance_type: string | null;
  insurance_status: string | null;
  provider_name: string | null;
  is_eu_citizen: boolean | null;
  residence_permit_valid_until: string | null;
  work_permit_valid_until: string | null;

  information_correct: boolean;
  privacy_notice_acknowledged: boolean;
  document_authenticity_confirmed: boolean;
  privacy_notice_version: string | null;
  declarations_confirmed_at: string | null;
};

export type OfficeGetApplicantDocumentsRpcRow = {
  requirement_id: string;
  document_type: string;
  is_required: boolean;
  document_id: string | null;
  status: OfficeApplicantDocumentStatus | null;
  original_filename: string | null;
  uploaded_at: string | null;
  rejection_reason: string | null;
  side?: string | null;
};

// Same canonical-order idea as lib/applicants/document-service.ts's
// CANONICAL_DOCUMENT_TYPE_ORDER, recreated here rather than imported —
// that map is a private, unexported detail of a file that also does
// far more (upload orchestration, Storage signing) which has no
// business being imported into an Office-only, read-only service. Any
// document_type not in the canonical catalog (shouldn't happen) sorts
// after every known type, in stable relative order — same fallback.
const CANONICAL_DOCUMENT_TYPE_ORDER = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition, index) => [definition.documentType, index]),
);

function canonicalDocumentOrderIndex(documentType: string): number {
  return CANONICAL_DOCUMENT_TYPE_ORDER.get(documentType) ?? Number.MAX_SAFE_INTEGER;
}

export function mapDetailRow(row: OfficeGetApplicantDetailRpcRow): Omit<OfficeApplicantDetail, "documents"> {
  return {
    applicantId: row.applicant_id,
    status: row.status,
    currentStep: row.current_step,
    lastActivityAt: row.last_activity_at,
    createdAt: row.created_at,
    submittedAt: row.submitted_at,
    completedAt: row.completed_at,

    firstName: row.first_name,
    lastName: row.last_name,
    dateOfBirth: row.date_of_birth,
    placeOfBirth: row.place_of_birth,
    countryOfBirth: row.country_of_birth,
    nationality: row.nationality,
    salutation: row.salutation,
    gender: row.gender,
    maritalStatus: row.marital_status,

    email: row.email,
    contactPhone: row.contact_phone,
    street: row.street,
    houseNumber: row.house_number,
    addressAddition: row.address_addition,
    postalCode: row.postal_code,
    city: row.city,
    country: row.country,

    currentStatus: row.current_status,
    otherCurrentStatus: row.other_current_status,
    preferredEmploymentType: row.preferred_employment_type,
    desiredStartDate: row.desired_start_date,
    // Representation conversion only (Postgres numeric may arrive as a
    // number or a string) — same convention as
    // lib/applicants/profile-service.ts's loadEmploymentDraft.
    weeklyHours: row.weekly_hours === null ? null : String(row.weekly_hours),
    employmentPriority: row.employment_priority,
    hasSecondaryEmployment: row.has_secondary_employment,
    secondaryEmploymentConfirmedAt: row.secondary_employment_confirmed_at,
    secondaryEmploymentType: row.secondary_employment_type,
    secondaryEmploymentOther: row.secondary_employment_other,
    secondaryEmployerName: row.secondary_employer_name,
    apprenticeshipCompanyName: row.apprenticeship_company_name,
    currentEmployerName: row.current_employer_name,
    currentEmploymentType: row.current_employment_type,
    hadTempAgencyEmployment18m: row.had_temp_agency_employment_18m,
    priorAgencyEmployerName: row.prior_agency_employer_name,
    priorAgencyFrom: row.prior_agency_from,
    priorAgencyTo: row.prior_agency_to,
    priorAgencyClientName: row.prior_agency_client_name,
    hadShortTermEmploymentThisYear: row.had_short_term_employment_this_year,
    shortTermEmploymentDays: row.short_term_employment_days,
    shortTermEmploymentYear: row.short_term_employment_year,

    accountHolder: row.account_holder,
    iban: row.iban,
    // Filled in by getOfficeApplicantDetail from office_get_applicant_bank.
    bankIdentification: EMPTY_STORED_BANK_IDENTIFICATION,
    taxId: row.tax_id,
    taxIdProvidedToOtherEmployer: row.tax_id_provided_to_other_employer,
    socialSecurityNumber: row.social_security_number,

    insuranceType: row.insurance_type,
    insuranceStatus: row.insurance_status,
    providerName: row.provider_name,
    isEuCitizen: row.is_eu_citizen,
    residencePermitValidUntil: row.residence_permit_valid_until,
    workPermitValidUntil: row.work_permit_valid_until,

    informationCorrect: row.information_correct,
    privacyNoticeAcknowledged: row.privacy_notice_acknowledged,
    documentAuthenticityConfirmed: row.document_authenticity_confirmed,
    privacyNoticeVersion: row.privacy_notice_version,
    declarationsConfirmedAt: row.declarations_confirmed_at,
  };
}

export function mapDocumentRow(row: OfficeGetApplicantDocumentsRpcRow): OfficeApplicantDocumentItem {
  return {
    requirementId: row.requirement_id,
    documentType: row.document_type,
    isRequired: row.is_required,
    documentId: row.document_id,
    status: row.status,
    originalFilename: row.original_filename,
    uploadedAt: row.uploaded_at,
    rejectionReason: row.rejection_reason,
    side: toDocumentSide(row.side),
  };
}

/**
 * Loads the full read-only Office applicant detail (profile + document
 * status) via office_get_applicant_detail_v2 and office_get_applicant_documents
 * (SECURITY DEFINER, service_role-only, Ticket 5.13.2C) — the sole
 * data-access path for /office/applicants/[applicantId]. Neither RPC is
 * ever called with broader intent than this function exposes: iban,
 * tax_id and social_security_number are passed through in full for the
 * protected Office detail page only (approved: Office must see exactly
 * which number is wrong before correcting it; SSN since Ticket P1-A2).
 * resume_token_hash/resume_token_id/storage_path are never selected by
 * either RPC in the first place.
 *
 * Three distinct outcomes, never collapsed into each other:
 *  - `{ status: "found", detail }` — a real, existing applicant.
 *  - `{ status: "not_found" }` — office_get_applicant_detail_v2's own
 *    P0002 ("applicant not found"), a normal, expected outcome for an
 *    unknown or invalid-but-well-formed UUID. The caller (a Server
 *    Component) is expected to render Next.js's notFound() for this —
 *    it is not an error and must never throw.
 *  - anything else (any other Postgrest error, or a response that
 *    doesn't match the RPC's guaranteed shape) — thrown as a generic
 *    Error, carrying no backend detail, for the existing Office error
 *    boundary to catch. Mirrors the exact same distinction
 *    lib/office/applicants-list-service.ts's listOfficeApplicants()
 *    and lib/office/session.ts's verifyOfficeSession() already
 *    establish elsewhere in the Office area.
 */
export async function getOfficeApplicantDetail(
  applicantId: string,
  officeBranch: Branch,
): Promise<OfficeApplicantDetailResult> {
  const supabase = createAdminClient();

  const [detailResult, documentsResult, bankResult] = await Promise.all([
    // T3: _v2 is the T1 superset of office_get_applicant_detail (same
    // signature, branch check and P0002/P0004 behavior, plus the ten
    // employment columns). iban/tax_id arrive raw and are shown in full
    // to authorized Office staff.
    supabase.rpc("office_get_applicant_detail_v2", {
      p_applicant_id: applicantId,
      p_office_branch: officeBranch,
    }),
    supabase.rpc("office_get_applicant_documents", {
      p_applicant_id: applicantId,
      p_office_branch: officeBranch,
    }),
    // BANK-02: same branch check as the two calls above.
    supabase.rpc("office_get_applicant_bank", {
      p_applicant_id: applicantId,
      p_office_branch: officeBranch,
    }),
  ]);

  if (detailResult.error) {
    if (detailResult.error.code === "P0002") {
      return { status: "not_found" };
    }
    console.error("Failed to load office applicant detail", {
      code: detailResult.error.code ?? "UNKNOWN",
    });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const detailRows = detailResult.data as OfficeGetApplicantDetailRpcRow[] | null;
  const detailRow = detailRows?.length === 1 ? detailRows[0] : undefined;
  if (!detailRow) {
    console.error("Failed to load office applicant detail", { code: "UNEXPECTED_RESPONSE_SHAPE" });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  // A P0002 here would mean the applicant vanished between the two
  // parallel calls — vanishingly unlikely (applicants are never
  // deleted by any application code path) and still handled safely:
  // any documentsResult error is an infrastructure failure, never
  // silently coerced into "no documents".
  if (documentsResult.error) {
    console.error("Failed to load office applicant documents", {
      code: documentsResult.error.code ?? "UNKNOWN",
    });
    throw new Error(GENERIC_ERROR_MESSAGE);
  }

  const documentRows = (documentsResult.data ?? []) as OfficeGetApplicantDocumentsRpcRow[];
  // Display enrichment: if the marks cannot be read the page still renders
  // (reminders independently fail closed on the same lookup).
  const notRequiredIds = documentRows.length > 0 ? await listNotRequiredRequirementIds(applicantId) : new Set<string>();
  // The bank identification is an enrichment of the bank section: if it cannot
  // be read (for example an application build newer than the database), the
  // page still renders and the bank is identified live from the IBAN instead.
  if (bankResult.error) {
    console.error("Failed to load office applicant bank identification", {
      code: bankResult.error.code ?? "UNKNOWN",
    });
  }
  const bankRows = bankResult.error ? null : (bankResult.data as BankIdentificationRow[] | null);

  const mappedDetail = {
    ...mapDetailRow(detailRow),
    bankIdentification: toStoredBankIdentification(bankRows?.[0]),
  };

  // Mannheim pilot ticket (Office document visibility cleanup): a row
  // stays visible only when it's currently applicable to this applicant
  // OR already has a document on it — never both-false. This is a
  // display-only filter over the DTO already assembled below; it never
  // touches office_get_applicant_documents, seed_applicant_document_
  // requirements, or is_required itself.
  //
  // "Currently applicable" is deliberately NOT the same thing as
  // row.isRequired — is_required is false in the DB for several types
  // (residence_permit, work_permit, school_certificate, university_
  // enrollment_certificate) even when they fully apply to this
  // applicant right now (see document-requirements.ts's own
  // isVisuallyRequired), so filtering on isRequired alone would wrongly
  // hide a currently-relevant, still-missing optional document. Instead
  // this recomputes true current applicability with the exact same
  // pure function the applicant-facing app already uses
  // (deriveApplicableDocumentRequirements), fed by this applicant's own
  // current profile — the same values office_get_applicant_documents'
  // own migration comment describes as what a requirement row can lag
  // behind once seeded (e.g. a status change after
  // seed_applicant_document_requirements last ran, which is additive-
  // only and never deletes a now-inapplicable row). That staleness is a
  // pre-existing condition of the seeding RPC, not something introduced
  // or fixed here — this filter only prevents it from ever reaching the
  // Office UI when nothing was ever uploaded for it.
  const applicableDocumentTypes = new Set(
    deriveApplicableDocumentRequirements({
      currentStatus: mappedDetail.currentStatus,
      isEuCitizen: mappedDetail.isEuCitizen,
    }).map((definition) => definition.documentType),
  );

  // Retired document types (Ticket P1: identity_document) never appear
  // in Office at all — not even a historical uploaded document. Their
  // rows stay in the database untouched; this is presentation only, and
  // every consumer of this DTO (document table, ZIP export, batch export)
  // inherits it.
  const notAttendedState = (await loadNotAttendedStates(new Map([[applicantId, mappedDetail.status]]))).get(applicantId);

  const operationalState = operationalStateOrDefault(
    await loadOperationalStates([applicantId], officeBranch),
    applicantId,
  );

  const archiveState = await getArchiveState(applicantId, officeBranch);

  return {
    status: "found",
    detail: {
      ...mappedDetail,
      archivedAt: archiveState?.archivedAt ?? null,
      lifecycleStage: archiveState?.lifecycleStage ?? null,
      remainingArchiveDays: archiveState?.remainingArchiveDays ?? null,
      archiveSource: archiveState?.source ?? null,
      archiveReason: archiveState?.reason ?? null,
      operationalOutcome: operationalState.outcome,
      operationalDecidedAt: operationalState.decidedAt,
      canMarkNichtAngetreten: operationalState.canMarkNichtAngetreten,
      canMarkManuellErledigt: operationalState.canMarkManuellErledigt,
      notAttended: notAttendedState?.notAttended ?? false,
      canMarkNotAttended: notAttendedState?.canMarkNotAttended ?? false,
      documents: documentRows
        .map(mapDocumentRow)
        .map((document) => ({ ...document, notRequired: notRequiredIds?.has(document.requirementId) ?? false }))
        .filter(
          (document) =>
            isActiveDocumentType(document.documentType) &&
            (applicableDocumentTypes.has(document.documentType) || document.documentId !== null),
        )
        .sort((a, b) => canonicalDocumentOrderIndex(a.documentType) - canonicalDocumentOrderIndex(b.documentType)),
    },
  };
}
