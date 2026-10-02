import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  loadPersonalDataDraft,
  loadAddressDraft,
  loadEmploymentDraft,
  loadBankDetailsDraft,
  loadAdditionalInfoDraft,
  type PersonalDataDraft,
  type AddressDraft,
  type EmploymentDraft,
  type BankDetailsDraft,
  type AdditionalInfoDraft,
} from "@/lib/applicants/profile-service";
import {
  loadApplicantDocumentsDraft,
  type ApplicantDocumentsDraft,
  type ApplicantDocumentStatus,
} from "@/lib/applicants/document-service";
import {
  GENDER_OPTIONS,
  SALUTATION_OPTIONS,
  MARITAL_STATUS_OPTIONS,
  resolveLegacyGenderValue,
  resolveLegacyMaritalStatusValue,
} from "@/lib/onboarding/personal-data-options";
import {
  CURRENT_STATUS_OPTIONS,
  EMPLOYMENT_TYPE_OPTIONS,
  EMPLOYMENT_PRIORITY_OPTIONS,
} from "@/lib/onboarding/employment-options";
import {
  INSURANCE_TYPE_OPTIONS,
  INSURANCE_STATUS_OPTIONS,
} from "@/lib/onboarding/additional-info-options";
import type { SubmitReviewPayload } from "@/lib/onboarding/review-schema";
import { maskTrailing4 } from "@/lib/utils/masking";

const GENERIC_ERROR_MESSAGE =
  "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut.";

export type ReviewDisplayRow = {
  label: string;
  value: string;
};

export type ReviewSectionId =
  | "personal-data"
  | "address"
  | "employment"
  | "bank-tax"
  | "additional-info";

export type ReviewSection = {
  id: ReviewSectionId;
  title: string;
  editHref: string;
  rows: ReviewDisplayRow[];
};

export type ReviewApplicantState = {
  email: string;
  status: string;
  submittedAt: string | null;
  completedAt: string | null;
};

export type ReviewDeclarations = {
  informationCorrect: boolean;
  privacyNoticeAcknowledged: boolean;
  documentAuthenticityConfirmed: boolean;
  privacyNoticeVersion: string | null;
  declarationsConfirmedAt: string | null;
};

export type ReviewDraft = {
  applicant: ReviewApplicantState;
  sections: ReviewSection[];
  documents: ApplicantDocumentsDraft;
  declarations: ReviewDeclarations;
  hasQualifyingDocument: boolean;
};

// ---------------------------------------------------------------------
// Display-formatting helpers. Private to this module — no other file
// should need to duplicate German label/date/masking logic for Review.
// ---------------------------------------------------------------------

/** null/undefined/whitespace-only → "–"; otherwise the trimmed value. */
function displayValue(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return "–";
  }
  const trimmed = value.trim();
  return trimmed === "" ? "–" : trimmed;
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Converts a YYYY-MM-DD value to German DD.MM.YYYY display via
 * deterministic string splitting — no Date object, no locale/timezone
 * involved, so there is no shifting risk. A value that isn't null/empty
 * but doesn't match the expected pattern is returned unchanged rather
 * than thrown on, since an unexpected stored value is still safer shown
 * as-is than dropped.
 */
function formatGermanDate(value: string | null): string {
  if (value === null) {
    return "–";
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return "–";
  }
  if (!ISO_DATE_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const [year, month, day] = trimmed.split("-");
  return `${day}.${month}.${year}`;
}

/**
 * Looks up a stored controlled value in an existing *_OPTIONS array
 * (never a new label map). Empty/null becomes "–"; a value that exists
 * but isn't in the current option list (legacy or otherwise unknown) is
 * preserved as plain text rather than discarded or replaced with an
 * invented label.
 */
function controlledLabel(
  rawValue: string,
  options: { value: string; label: string }[],
): string {
  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return "–";
  }
  const match = options.find((option) => option.value === trimmed);
  return match ? match.label : trimmed;
}

/**
 * Same lookup as controlledLabel, but for Personal Data's gender/marital
 * fields specifically: applies the exact legacy-value resolution
 * personal-data/page.tsx already performs (resolveLegacyGenderValue /
 * resolveLegacyMaritalStatusValue) before the label lookup, so Review
 * never shows a stale English legacy value that the form itself would
 * have silently upgraded to German.
 */
function personalDataControlledLabel(
  rawValue: string | null,
  options: { value: string; label: string }[],
  resolveLegacy: (value: string) => string,
): string {
  return controlledLabel(resolveLegacy(rawValue ?? ""), options);
}

// ---------------------------------------------------------------------
// Section builders
// ---------------------------------------------------------------------

function buildPersonalDataSection(
  draft: PersonalDataDraft,
  resumeTokenId: string,
): ReviewSection {
  return {
    id: "personal-data",
    title: "Persönliche Angaben",
    editHref: `/onboarding/${resumeTokenId}/personal-data`,
    rows: [
      { label: "Anrede", value: controlledLabel(draft.salutation ?? "", SALUTATION_OPTIONS) },
      { label: "Vorname", value: displayValue(draft.firstName) },
      { label: "Nachname", value: displayValue(draft.lastName) },
      { label: "Geburtsdatum", value: formatGermanDate(draft.dateOfBirth) },
      { label: "Geburtsort", value: displayValue(draft.placeOfBirth) },
      { label: "Geburtsland", value: displayValue(draft.countryOfBirth) },
      { label: "Staatsangehörigkeit", value: displayValue(draft.nationality) },
      {
        label: "Geschlecht",
        value: personalDataControlledLabel(draft.gender, GENDER_OPTIONS, resolveLegacyGenderValue),
      },
      {
        label: "Familienstand",
        value: personalDataControlledLabel(
          draft.maritalStatus,
          MARITAL_STATUS_OPTIONS,
          resolveLegacyMaritalStatusValue,
        ),
      },
    ],
  };
}

function buildAddressSection(draft: AddressDraft, resumeTokenId: string): ReviewSection {
  return {
    id: "address",
    title: "Adresse und Kontakt",
    editHref: `/onboarding/${resumeTokenId}/address`,
    rows: [
      { label: "E-Mail", value: displayValue(draft.email) },
      { label: "Straße", value: displayValue(draft.street) },
      { label: "Hausnummer", value: displayValue(draft.houseNumber) },
      { label: "Adresszusatz", value: displayValue(draft.addressAddition) },
      { label: "Postleitzahl", value: displayValue(draft.postalCode) },
      { label: "Stadt", value: displayValue(draft.city) },
      { label: "Land", value: displayValue(draft.country) },
      { label: "Telefonnummer", value: displayValue(draft.contactPhone) },
    ],
  };
}

function buildEmploymentSection(draft: EmploymentDraft, resumeTokenId: string): ReviewSection {
  // "Sonstiger Status" only ever means something when currentStatus is
  // literally "other" — otherwise it's shown as "–" regardless of
  // whatever stray value the column might hold.
  const otherStatusValue =
    draft.currentStatus === "other" ? displayValue(draft.otherCurrentStatus) : "–";

  return {
    id: "employment",
    title: "Beschäftigungsangaben",
    editHref: `/onboarding/${resumeTokenId}/employment`,
    rows: [
      {
        label: "Aktueller Status",
        value: controlledLabel(draft.currentStatus ?? "", CURRENT_STATUS_OPTIONS),
      },
      { label: "Sonstiger Status", value: otherStatusValue },
      {
        label: "Art der Beschäftigung",
        value: controlledLabel(draft.preferredEmploymentType ?? "", EMPLOYMENT_TYPE_OPTIONS),
      },
      { label: "Gewünschter Eintrittstermin", value: formatGermanDate(draft.desiredStartDate) },
      // Displayed exactly as stored — no unit suffix invented. No
      // existing UI anywhere in this project displays a "X Stunden"
      // value suffix (the only "Stunden" occurrence in the codebase is
      // inside a validation error message, not a display convention),
      // so none is added here either.
      { label: "Gewünschte Wochenstunden", value: displayValue(draft.weeklyHours) },
      {
        label: "Haupt- oder Nebenbeschäftigung",
        value: controlledLabel(draft.employmentPriority ?? "", EMPLOYMENT_PRIORITY_OPTIONS),
      },
    ],
  };
}

function buildBankDetailsSection(draft: BankDetailsDraft, resumeTokenId: string): ReviewSection {
  return {
    id: "bank-tax",
    title: "Bank- und Steuerangaben",
    editHref: `/onboarding/${resumeTokenId}/bank-tax`,
    rows: [
      { label: "Kontoinhaber", value: displayValue(draft.accountHolder) },
      { label: "IBAN", value: maskTrailing4(draft.iban) },
      { label: "Steuer-ID", value: maskTrailing4(draft.taxId) },
      {
        label: "Sozialversicherungsnummer",
        value: maskTrailing4(draft.socialSecurityNumber),
      },
    ],
  };
}

function buildAdditionalInfoSection(
  draft: AdditionalInfoDraft,
  resumeTokenId: string,
): ReviewSection {
  const rows: ReviewDisplayRow[] = [
    {
      label: "Versicherungsart",
      value: controlledLabel(draft.insuranceType ?? "", INSURANCE_TYPE_OPTIONS),
    },
    {
      label: "Versicherungsstatus",
      value: controlledLabel(draft.insuranceStatus ?? "", INSURANCE_STATUS_OPTIONS),
    },
    { label: "Krankenkasse", value: displayValue(draft.providerName) },
  ];

  // No manual "EU-Bürger/in" row (Ticket 5.11.6B) — nationality (shown
  // once, in the Personal Data section) is now the sole source of EU
  // status, and duplicating it here as if it were separately answered
  // would misrepresent how the value was actually determined.
  //
  // Permit rows only ever apply to a confirmed non-EU applicant
  // (draft.isEuCitizen === false) — an EU applicant's permit columns
  // are always null (enforced server-side by both update_personal_data
  // and update_additional_info), and a still-undetermined (null)
  // applicant has no permit dates to show at all. Each date is shown
  // only when actually supplied (UX refinement ticket: residence/work
  // permit are no longer yes/no questions — an applicant who hasn't
  // supplied a date yet simply sees no row, not an empty "–" one),
  // rather than the old fixed pair of "Gültiger Aufenthaltstitel"/
  // "Gültige Arbeitserlaubnis" yes/no rows.
  if (draft.isEuCitizen === false) {
    if (draft.residencePermitValidUntil) {
      rows.push({
        label: "Aufenthaltstitel gültig bis",
        value: formatGermanDate(draft.residencePermitValidUntil),
      });
    }
    if (draft.workPermitValidUntil) {
      rows.push({
        label: "Arbeitserlaubnis gültig bis",
        value: formatGermanDate(draft.workPermitValidUntil),
      });
    }
  }

  return {
    id: "additional-info",
    title: "Weitere Angaben",
    editHref: `/onboarding/${resumeTokenId}/additional-info`,
    rows,
  };
}

// ---------------------------------------------------------------------
// Private applicant/declaration loader
// ---------------------------------------------------------------------

type ApplicantDeclarationState = {
  email: string | null;
  status: string;
  submittedAt: string | null;
  completedAt: string | null;
  informationCorrect: boolean;
  privacyNoticeAcknowledged: boolean;
  documentAuthenticityConfirmed: boolean;
  privacyNoticeVersion: string | null;
  declarationsConfirmedAt: string | null;
};

/**
 * Loads exactly the applicant/declaration columns no existing loader
 * covers (submitted_at, completed_at, status, and the five declaration
 * columns), plus email — the one column loadAddressDraft already reads,
 * duplicated here rather than imported since it's a single-column,
 * single-table query with nothing to share. The two queries run
 * concurrently since neither depends on the other.
 */
async function loadApplicantDeclarationState(
  applicantId: string,
): Promise<ApplicantDeclarationState | null> {
  const supabase = createAdminClient();

  const [applicantResult, profileResult] = await Promise.all([
    supabase
      .from("applicants")
      .select("email, status, submitted_at, completed_at")
      .eq("id", applicantId)
      .maybeSingle(),
    supabase
      .from("applicant_profiles")
      .select(
        "information_correct, privacy_notice_acknowledged, document_authenticity_confirmed, privacy_notice_version, declarations_confirmed_at",
      )
      .eq("applicant_id", applicantId)
      .maybeSingle(),
  ]);

  if (applicantResult.error) {
    console.error("Failed to load applicant declaration state", {
      code: applicantResult.error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (profileResult.error) {
    console.error("Failed to load applicant declaration state", {
      code: profileResult.error.code ?? "UNKNOWN",
    });
    return null;
  }

  if (!applicantResult.data || !profileResult.data) {
    return null;
  }

  return {
    email: applicantResult.data.email,
    status: applicantResult.data.status,
    submittedAt: applicantResult.data.submitted_at,
    completedAt: applicantResult.data.completed_at,
    informationCorrect: profileResult.data.information_correct,
    privacyNoticeAcknowledged: profileResult.data.privacy_notice_acknowledged,
    documentAuthenticityConfirmed: profileResult.data.document_authenticity_confirmed,
    privacyNoticeVersion: profileResult.data.privacy_notice_version,
    declarationsConfirmedAt: profileResult.data.declarations_confirmed_at,
  };
}

const QUALIFYING_DOCUMENT_STATUSES = new Set<ApplicantDocumentStatus>([
  "uploaded",
  "verified",
  "rejected",
]);

/**
 * true when at least one document is uploaded/verified/rejected —
 * pending_upload (not yet confirmed) and superseded (historical) never
 * qualify. Deliberately independent of document *completeness*
 * (requiredCount/completedRequiredCount) — an optional document alone
 * is enough to require the authenticity checkbox.
 */
function computeHasQualifyingDocument(documents: ApplicantDocumentsDraft): boolean {
  return documents.documents.some((document) => QUALIFYING_DOCUMENT_STATUSES.has(document.status));
}

/**
 * Loads every section of onboarding data for one applicant and returns
 * one normalized, display-ready ReviewDraft — labels resolved, dates
 * formatted, IBAN/Steuer-ID masked. Returns null if any required loader
 * fails, rather than fabricating a partial draft.
 *
 * resumeTokenId is used only to build each section's editHref; neither
 * it nor applicantId appears anywhere in the returned object.
 */
export async function loadReviewDraft(
  applicantId: string,
  resumeTokenId: string,
): Promise<ReviewDraft | null> {
  const [personalData, address, employment, bankDetails, additionalInfo, documents, applicantState] =
    await Promise.all([
      loadPersonalDataDraft(applicantId),
      loadAddressDraft(applicantId),
      loadEmploymentDraft(applicantId),
      loadBankDetailsDraft(applicantId),
      loadAdditionalInfoDraft(applicantId),
      loadApplicantDocumentsDraft(applicantId),
      loadApplicantDeclarationState(applicantId),
    ]);

  if (
    !personalData ||
    !address ||
    !employment ||
    !bankDetails ||
    !additionalInfo ||
    !documents ||
    !applicantState
  ) {
    return null;
  }

  return {
    applicant: {
      // applicants.email is NOT NULL in the database; the ?? "" guard
      // only covers the query result's defensive nullable type.
      email: applicantState.email ?? "",
      status: applicantState.status,
      submittedAt: applicantState.submittedAt,
      completedAt: applicantState.completedAt,
    },
    sections: [
      buildPersonalDataSection(personalData, resumeTokenId),
      buildAddressSection(address, resumeTokenId),
      buildEmploymentSection(employment, resumeTokenId),
      buildBankDetailsSection(bankDetails, resumeTokenId),
      buildAdditionalInfoSection(additionalInfo, resumeTokenId),
    ],
    documents,
    declarations: {
      informationCorrect: applicantState.informationCorrect,
      privacyNoticeAcknowledged: applicantState.privacyNoticeAcknowledged,
      documentAuthenticityConfirmed: applicantState.documentAuthenticityConfirmed,
      privacyNoticeVersion: applicantState.privacyNoticeVersion,
      declarationsConfirmedAt: applicantState.declarationsConfirmedAt,
    },
    hasQualifyingDocument: computeHasQualifyingDocument(documents),
  };
}

// ---------------------------------------------------------------------
// Final submission
// ---------------------------------------------------------------------

export type SubmitApplicantOnboardingResult =
  | { success: true; status: string; submittedAt: string | null }
  | { success: false; error: string };

/**
 * Calls the submit_applicant_onboarding RPC, which performs all
 * completeness/declaration validation and the atomic status transition
 * server-side (see the migration for the exact rules). On success,
 * reloads only status/submitted_at — never the applicant id, email, or
 * declaration values — to build the returned result.
 */
export async function submitApplicantOnboarding(
  applicantId: string,
  payload: SubmitReviewPayload,
): Promise<SubmitApplicantOnboardingResult> {
  const supabase = createAdminClient();

  const { error: rpcError } = await supabase.rpc("submit_applicant_onboarding", {
    p_applicant_id: applicantId,
    p_information_correct: payload.informationCorrect,
    p_privacy_notice_acknowledged: payload.privacyNoticeAcknowledged,
    p_document_authenticity_confirmed: payload.documentAuthenticityConfirmed,
    p_privacy_notice_version: payload.privacyNoticeVersion,
  });

  if (rpcError) {
    console.error("Failed to submit applicant onboarding", {
      code: rpcError.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const { data, error: reloadError } = await supabase
    .from("applicants")
    .select("status, submitted_at")
    .eq("id", applicantId)
    .maybeSingle();

  if (reloadError || !data) {
    console.error("Failed to submit applicant onboarding", {
      code: reloadError?.code ?? "UNKNOWN",
    });
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  return {
    success: true,
    status: data.status,
    submittedAt: data.submitted_at,
  };
}
