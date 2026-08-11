import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { maskTrailing4 } from "@/lib/utils/masking";
import { DOCUMENT_REQUIREMENT_DEFINITIONS } from "@/lib/onboarding/document-requirements";
import type {
  OfficeApplicantCurrentStatus,
  OfficeApplicantStatus,
} from "@/lib/office/applicants-list-service";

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
};

export type OfficeApplicantDetail = {
  applicantId: string;
  status: OfficeApplicantStatus;
  currentStep: number;
  progressPercentage: number;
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
  secondaryEmploymentType: string | null;
  secondaryEmploymentOther: string | null;
  apprenticeshipCompanyName: string | null;

  accountHolder: string | null;
  /** Never the raw value — see maskTrailing4. */
  ibanMasked: string;
  /** Never the raw value — see maskTrailing4. */
  taxIdMasked: string;

  insuranceType: string | null;
  insuranceStatus: string | null;
  providerName: string | null;
  isEuCitizen: boolean | null;
  hasResidencePermit: boolean | null;
  hasWorkPermit: boolean | null;
  permitValidUntil: string | null;

  informationCorrect: boolean;
  privacyNoticeAcknowledged: boolean;
  documentAuthenticityConfirmed: boolean;
  privacyNoticeVersion: string | null;
  declarationsConfirmedAt: string | null;

  documents: OfficeApplicantDocumentItem[];
};

export type OfficeApplicantDetailResult =
  | { status: "found"; detail: OfficeApplicantDetail }
  | { status: "not_found" };

type OfficeGetApplicantDetailRpcRow = {
  applicant_id: string;
  status: OfficeApplicantStatus;
  current_step: number;
  progress_percentage: number;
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
  secondary_employment_type: string | null;
  secondary_employment_other: string | null;
  apprenticeship_company_name: string | null;

  account_holder: string | null;
  iban: string | null;
  tax_id: string | null;

  insurance_type: string | null;
  insurance_status: string | null;
  provider_name: string | null;
  is_eu_citizen: boolean | null;
  has_residence_permit: boolean | null;
  has_work_permit: boolean | null;
  permit_valid_until: string | null;

  information_correct: boolean;
  privacy_notice_acknowledged: boolean;
  document_authenticity_confirmed: boolean;
  privacy_notice_version: string | null;
  declarations_confirmed_at: string | null;
};

type OfficeGetApplicantDocumentsRpcRow = {
  requirement_id: string;
  document_type: string;
  is_required: boolean;
  document_id: string | null;
  status: OfficeApplicantDocumentStatus | null;
  original_filename: string | null;
  uploaded_at: string | null;
  rejection_reason: string | null;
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

function mapDetailRow(row: OfficeGetApplicantDetailRpcRow): Omit<OfficeApplicantDetail, "documents"> {
  return {
    applicantId: row.applicant_id,
    status: row.status,
    currentStep: row.current_step,
    progressPercentage: row.progress_percentage,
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
    secondaryEmploymentType: row.secondary_employment_type,
    secondaryEmploymentOther: row.secondary_employment_other,
    apprenticeshipCompanyName: row.apprenticeship_company_name,

    accountHolder: row.account_holder,
    ibanMasked: maskTrailing4(row.iban),
    taxIdMasked: maskTrailing4(row.tax_id),

    insuranceType: row.insurance_type,
    insuranceStatus: row.insurance_status,
    providerName: row.provider_name,
    isEuCitizen: row.is_eu_citizen,
    hasResidencePermit: row.has_residence_permit,
    hasWorkPermit: row.has_work_permit,
    permitValidUntil: row.permit_valid_until,

    informationCorrect: row.information_correct,
    privacyNoticeAcknowledged: row.privacy_notice_acknowledged,
    documentAuthenticityConfirmed: row.document_authenticity_confirmed,
    privacyNoticeVersion: row.privacy_notice_version,
    declarationsConfirmedAt: row.declarations_confirmed_at,
  };
}

function mapDocumentRow(row: OfficeGetApplicantDocumentsRpcRow): OfficeApplicantDocumentItem {
  return {
    requirementId: row.requirement_id,
    documentType: row.document_type,
    isRequired: row.is_required,
    documentId: row.document_id,
    status: row.status,
    originalFilename: row.original_filename,
    uploadedAt: row.uploaded_at,
    rejectionReason: row.rejection_reason,
  };
}

/**
 * Loads the full read-only Office applicant detail (profile + document
 * status) via office_get_applicant_detail and office_get_applicant_documents
 * (SECURITY DEFINER, service_role-only, Ticket 5.13.2C) — the sole
 * data-access path for /office/applicants/[applicantId]. Neither RPC is
 * ever called with broader intent than this function exposes: iban and
 * tax_id are masked here, before the DTO is constructed — the raw
 * values never leave this function. resume_token_hash/resume_token_id/
 * storage_path are never selected by either RPC in the first place.
 *
 * Three distinct outcomes, never collapsed into each other:
 *  - `{ status: "found", detail }` — a real, existing applicant.
 *  - `{ status: "not_found" }` — office_get_applicant_detail's own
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
export async function getOfficeApplicantDetail(applicantId: string): Promise<OfficeApplicantDetailResult> {
  const supabase = createAdminClient();

  const [detailResult, documentsResult] = await Promise.all([
    supabase.rpc("office_get_applicant_detail", { p_applicant_id: applicantId }),
    supabase.rpc("office_get_applicant_documents", { p_applicant_id: applicantId }),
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

  return {
    status: "found",
    detail: {
      ...mapDetailRow(detailRow),
      documents: documentRows
        .map(mapDocumentRow)
        .sort((a, b) => canonicalDocumentOrderIndex(a.documentType) - canonicalDocumentOrderIndex(b.documentType)),
    },
  };
}
