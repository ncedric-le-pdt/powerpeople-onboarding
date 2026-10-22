import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { bankDetailsNeedAttention, taxIdQuestionNeedsAttention } from "@/lib/onboarding/bank-details-schema";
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
  MARITAL_STATUS_DISPLAY_OPTIONS,
  resolveLegacyGenderValue,
  resolveLegacyMaritalStatusValue,
} from "@/lib/onboarding/personal-data-options";
import {
  CURRENT_EMPLOYMENT_TYPE_OPTIONS,
  CURRENT_STATUS_OPTIONS,
  EMPLOYER_STATUSES,
  SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS,
} from "@/lib/onboarding/employment-options";
import { employmentNeedsRevisitToday } from "@/lib/onboarding/employment-answers";
import { berlinToday } from "@/lib/utils/berlin-date";
import {
  INSURANCE_TYPE_OPTIONS,
  INSURANCE_STATUS_OPTIONS,
} from "@/lib/onboarding/additional-info-options";
import { FORM_OUTDATED_MESSAGE, REVIEW_OUTDATED_MESSAGE, type SubmitReviewPayload } from "@/lib/onboarding/review-schema";
import { maskTrailing4 } from "@/lib/utils/masking";
import { effectiveBankFacts, resolveBankView } from "@/lib/bank/resolve";
import { reviewedBankFingerprints, type ReviewedBankFingerprints } from "@/lib/applicants/review-fingerprint";
import { ensureBankIdentification } from "@/lib/bank/ensure-identification";
import { findApplicationGateRefusal } from "@/lib/applicants/submission-guard";
import { bankNameLabel, bicLabel } from "@/lib/bank/types";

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
  /**
   * T2: true only for an IN-PROGRESS applicant who must revisit
   * Beschäftigung today (employmentNeedsRevisitToday: persisted answers
   * incomplete under the T1 contract, or a saved Vorbeschäftigung period
   * that has drifted out of today's 18-month window) — drives Review's
   * "Bitte ergänzen bzw. aktualisieren" notice and the client-side
   * Absenden block. Always false for submitted/completed/archived
   * applicants: they are never reopened, re-evaluated against the moving
   * window, or asked for the new answers. Guidance only — the authority is
   * submit_applicant_onboarding (T6, P0008).
   */
  employmentNeedsAttention: boolean;
  /**
   * BANK-01: true only for an IN-PROGRESS applicant whose stored bank details
   * cannot be submitted (account holder missing/blank, IBAN missing/invalid)
   * — drives the Review page's "Bank- und Steuerangaben ergänzen" notice and
   * the client-side Absenden block. Guidance only; the authority is
   * submit_applicant_onboarding (P0004, hint bank_details_invalid).
   */
  bankNeedsAttention: boolean;
  /**
   * True only for an IN-PROGRESS applicant who has not yet answered the Steuer-ID follow-up
   * question (stored NULL, never read as Nein) - drives a Review notice and blocks Absenden.
   * Guidance only; the authority is submit_applicant_onboarding (P0004, hint
   * tax_id_other_employer_missing).
   */
  taxQuestionNeedsAttention: boolean;
  /**
   * EIN-01C: fingerprints of the bank information THIS page shows (holder + IBAN, bank facts).
   * They travel to the browser and back with "Absenden"; the submit RPC refuses when the stored
   * state no longer matches, so bank information that changed after this page was rendered is
   * never recorded next to the applicant's confirmation of the old information. Hashes only -
   * no IBAN, name or BIC.
   */
  reviewedBank: ReviewedBankFingerprints;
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
          MARITAL_STATUS_DISPLAY_OPTIONS,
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

function yesNoLabel(value: boolean): string {
  return value ? "Ja" : "Nein";
}

/**
 * T2: shows what the Employment step actually collects. Conditional rows
 * appear only where they apply, and the T2 rows only when answered — so
 * historical submitted/completed/archived applicants (all T2 columns NULL)
 * render exactly their existing answers, without "–" noise. The legacy
 * preferred_employment_type / weekly_hours / employment_priority columns
 * (no longer collected since Ticket 5.11.3) are not shown here; Office
 * still displays them.
 */
function buildEmploymentSection(draft: EmploymentDraft, resumeTokenId: string): ReviewSection {
  const rows: ReviewDisplayRow[] = [
    {
      label: "Aktueller Status",
      value: controlledLabel(draft.currentStatus ?? "", CURRENT_STATUS_OPTIONS),
    },
  ];

  if (draft.currentStatus === "other") {
    rows.push({ label: "Sonstiger Status", value: displayValue(draft.otherCurrentStatus) });
  }

  if (EMPLOYER_STATUSES.has(draft.currentStatus ?? "") && draft.currentEmployerName !== null) {
    rows.push({ label: "Arbeitgeber", value: displayValue(draft.currentEmployerName) });
  }

  if (draft.currentStatus === "employed" && draft.currentEmploymentType !== null) {
    rows.push({
      label: "Beschäftigungsumfang",
      value: controlledLabel(draft.currentEmploymentType, CURRENT_EMPLOYMENT_TYPE_OPTIONS),
    });
  }

  if (draft.currentStatus === "apprentice") {
    rows.push({ label: "Ausbildungsbetrieb", value: displayValue(draft.apprenticeshipCompanyName) });
  }

  if (draft.hasSecondaryEmployment !== null) {
    rows.push({ label: "Aktuelle Nebenbeschäftigung", value: yesNoLabel(draft.hasSecondaryEmployment) });
    if (draft.hasSecondaryEmployment) {
      rows.push({
        label: "Art der Nebenbeschäftigung",
        value: controlledLabel(draft.secondaryEmploymentType ?? "", SECONDARY_EMPLOYMENT_TYPE_DISPLAY_OPTIONS),
      });
      if (draft.secondaryEmploymentType === "other") {
        rows.push({
          label: "Sonstige Nebenbeschäftigung",
          value: displayValue(draft.secondaryEmploymentOther),
        });
      }
      if (draft.secondaryEmploymentType !== null) {
        rows.push({
          label: "Arbeitgeber / Ausbildungsbetrieb (Nebenbeschäftigung)",
          value: displayValue(draft.secondaryEmployerName),
        });
      }
    }
  }

  if (draft.hadTempAgencyEmployment18m !== null) {
    rows.push({
      label: "Vorbeschäftigung über Personaldienstleister (letzte 18 Monate)",
      value: yesNoLabel(draft.hadTempAgencyEmployment18m),
    });
    if (draft.hadTempAgencyEmployment18m) {
      rows.push(
        { label: "Personaldienstleister (Arbeitgeber)", value: displayValue(draft.priorAgencyEmployerName) },
        {
          label: "Zeitraum",
          value: `${formatGermanDate(draft.priorAgencyFrom)} – ${formatGermanDate(draft.priorAgencyTo)}`,
        },
        { label: "Kunde / Einsatzbetrieb", value: displayValue(draft.priorAgencyClientName) },
      );
    }
  }

  // Always labelled with the STORED calendar year, so an answer given for
  // a previous year reads correctly instead of looking like this year's.
  if (draft.hadShortTermEmploymentThisYear !== null && draft.shortTermEmploymentYear !== null) {
    rows.push({
      label: `Kurzfristige Beschäftigung im Jahr ${draft.shortTermEmploymentYear}`,
      value:
        draft.hadShortTermEmploymentThisYear && draft.shortTermEmploymentDays !== null
          ? `Ja, ${draft.shortTermEmploymentDays} ${draft.shortTermEmploymentDays === 1 ? "Tag" : "Tage"}`
          : yesNoLabel(draft.hadShortTermEmploymentThisYear),
    });
  }

  rows.push({
    label: "Frühestmöglicher Eintrittstermin",
    value: formatGermanDate(draft.desiredStartDate),
  });

  return {
    id: "employment",
    title: "Beschäftigungsangaben",
    editHref: `/onboarding/${resumeTokenId}/employment`,
    rows,
  };
}

function buildBankDetailsSection(draft: BankDetailsDraft, resumeTokenId: string): ReviewSection {
  // The bank behind the IBAN, exactly as the bank step showed it (BANK-02): the stored
  // identification when there is one, derived live for an IBAN saved before BANK-02. Shown so
  // the applicant sees what the bank facts of their submission are; nothing is invented, and
  // an unknown bank or a foreign IBAN is stated as such. No row without a valid IBAN.
  const bankView = resolveBankView(draft.iban, draft.bankIdentification);
  const bankRows: ReviewDisplayRow[] =
    bankView.state === "none"
      ? []
      : [
          { label: "Bank", value: bankNameLabel(bankView) },
          { label: "BIC", value: bicLabel(bankView) },
        ];

  return {
    id: "bank-tax",
    title: "Bank- und Steuerangaben",
    editHref: `/onboarding/${resumeTokenId}/bank-tax`,
    rows: [
      { label: "Kontoinhaber", value: displayValue(draft.accountHolder) },
      { label: "IBAN", value: maskTrailing4(draft.iban) },
      ...bankRows,
      { label: "Steuer-ID", value: maskTrailing4(draft.taxId) },
      {
        label: "Steuer-ID bei anderem Arbeitgeber abgegeben und darüber abgerechnet",
        value:
          typeof draft.taxIdProvidedToOtherEmployer === "boolean"
            ? yesNoLabel(draft.taxIdProvidedToOtherEmployer)
            : "–",
      },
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
    employmentNeedsAttention:
      applicantState.status === "in_progress" &&
      employmentNeedsRevisitToday(employment, berlinToday()),
    bankNeedsAttention:
      applicantState.status === "in_progress" && bankDetailsNeedAttention(bankDetails),
    taxQuestionNeedsAttention:
      applicantState.status === "in_progress" && taxIdQuestionNeedsAttention(bankDetails),
    reviewedBank: reviewedBankFingerprints({
      accountHolder: bankDetails.accountHolder,
      iban: bankDetails.iban,
      bank: effectiveBankFacts(bankDetails.iban, bankDetails.bankIdentification),
    }),
  };
}

// ---------------------------------------------------------------------
// Final submission
// ---------------------------------------------------------------------

export type SubmitApplicantOnboardingResult =
  | { success: true; status: string; submittedAt: string | null }
  | { success: false; error: string; code?: SubmitRefusalCode };

export type SubmitRefusalCode =
  | "employment_needs_attention"
  | "bank_details_need_attention"
  // The Steuer-ID follow-up question is unanswered (the database refused: nothing was written).
  | "tax_question_need_attention"
  // The questionnaire changed between rendering the Review page and submitting it, or the
  // page was rendered for a catalog this server no longer serves: reload and confirm again.
  | "form_outdated"
  // The bank information (holder, IBAN, bank facts) changed after this Review page was
  // rendered: nothing was submitted; the reloaded page shows the current information.
  | "review_outdated";

export { FORM_OUTDATED_MESSAGE, REVIEW_OUTDATED_MESSAGE };

/**
 * What a submission proves about the form it was made with. All three values are produced or
 * verified on the server: the catalog hash is the server's own, the session id comes from the
 * URL after the resume-token cookie was verified. The database re-checks each of them.
 */
export type SubmissionFormEvidence = {
  formVersion: string;
  catalogSha256: string;
  /** The verified resumeTokenId (public lookup id) of the session that is submitting. */
  sessionResumeTokenId: string;
  /** Fingerprints of the bank information the Review page showed (echoed by the browser, checked by the database). */
  reviewedBank: ReviewedBankFingerprints;
};

// BANK-01: submit_applicant_onboarding refuses a first submission with
// P0004 (hint bank_details_invalid) when the stored account holder is blank
// or the stored IBAN is invalid. The applicant's recovery is the bank step.
export const BANK_DETAILS_NEED_ATTENTION_MESSAGE =
  "Bitte prüfen Sie zuerst Ihre Bank- und Steuerangaben: Kontoinhaber und eine gültige IBAN sind erforderlich.";

// Steuer-ID follow-up question: submit_applicant_onboarding refuses a first submission with
// P0004 (hint tax_id_other_employer_missing) while the stored answer is NULL. Recovery: the bank step.
export const TAX_QUESTION_NEED_ATTENTION_MESSAGE =
  "Bitte beantworten Sie zuerst in den Bank- und Steuerangaben, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben haben.";

// T6: submit_applicant_onboarding refuses a first submission with
// P0008 (hint employment_incomplete | employment_revisit) when the stored
// employment answers are incomplete or need a revisit today. Both hints
// have the same applicant recovery (back to Beschäftigung), so they map
// to one application code; the hint stays in the database/tests only.
export const EMPLOYMENT_NEEDS_ATTENTION_MESSAGE =
  "Bitte prüfen und aktualisieren Sie zuerst Ihre Angaben zur Beschäftigung.";

/**
 * Calls the strict submit_applicant_onboarding_v2 RPC (EIN-01B/C), which performs all
 * completeness/declaration validation, verifies the catalog hash and the submitting session,
 * writes the immutable submission snapshot and makes the atomic status transition in one
 * transaction (see the migrations for the exact rules). Before that, a missing bank
 * identification of a pre-BANK-02 draft is derived (best effort; it never blocks).
 * On success, reloads only status/submitted_at — never the applicant id, email, or
 * declaration values — to build the returned result.
 */
export async function submitApplicantOnboarding(
  applicantId: string,
  payload: SubmitReviewPayload,
  evidence: SubmissionFormEvidence,
): Promise<SubmitApplicantOnboardingResult> {
  const supabase = createAdminClient();

  // The questionnaire rules (Steuer-ID question answered, Nebenbeschäftigung reconfirmed, ...) hold from the
  // moment this application is live, whether or not the matching database gate is active yet. Nothing is written.
  const refusal = await findApplicationGateRefusal(applicantId);
  if (refusal === "unavailable") {
    // The guard could not read the stored answers: fail closed. Generic and retryable; nothing is written, no
    // submission RPC is called, and neither the applicant nor the error detail is logged.
    console.error("Failed to verify submission preconditions");
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }
  if (refusal === "tax_question") {
    return { success: false, error: TAX_QUESTION_NEED_ATTENTION_MESSAGE, code: "tax_question_need_attention" };
  }
  if (refusal === "employment") {
    return { success: false, error: EMPLOYMENT_NEEDS_ATTENTION_MESSAGE, code: "employment_needs_attention" };
  }

  await ensureBankIdentification(applicantId);

  const { error: rpcError } = await supabase.rpc("submit_applicant_onboarding_v2", {
    p_applicant_id: applicantId,
    p_information_correct: payload.informationCorrect,
    p_privacy_notice_acknowledged: payload.privacyNoticeAcknowledged,
    p_document_authenticity_confirmed: payload.documentAuthenticityConfirmed,
    p_privacy_notice_version: payload.privacyNoticeVersion,
    p_form_version: evidence.formVersion,
    p_catalog_sha256: evidence.catalogSha256,
    p_session_resume_token_id: evidence.sessionResumeTokenId,
    p_reviewed_account_sha256: evidence.reviewedBank.accountSha256,
    p_reviewed_bank_sha256: evidence.reviewedBank.bankSha256,
  });

  if (rpcError) {
    console.error("Failed to submit applicant onboarding", {
      code: rpcError.code ?? "UNKNOWN",
      ...(rpcError.hint ? { hint: rpcError.hint } : {}),
    });
    // The bank information changed after the Review page was rendered: nothing was written.
    if (rpcError.code === "P0003" && rpcError.hint === "review_outdated") {
      return { success: false, error: REVIEW_OUTDATED_MESSAGE, code: "review_outdated" };
    }
    // The database refused the catalog the browser proved: nothing was written.
    if (rpcError.code === "P0004" && (rpcError.hint === "catalog_mismatch" || rpcError.hint === "privacy_version_mismatch")) {
      return { success: false, error: FORM_OUTDATED_MESSAGE, code: "form_outdated" };
    }
    if (
      rpcError.code === "P0008" &&
      (rpcError.hint === "employment_incomplete" || rpcError.hint === "employment_revisit")
    ) {
      return {
        success: false,
        error: EMPLOYMENT_NEEDS_ATTENTION_MESSAGE,
        code: "employment_needs_attention",
      };
    }
    if (rpcError.code === "P0004" && rpcError.hint === "bank_details_invalid") {
      return {
        success: false,
        error: BANK_DETAILS_NEED_ATTENTION_MESSAGE,
        code: "bank_details_need_attention",
      };
    }
    if (rpcError.code === "P0004" && rpcError.hint === "tax_id_other_employer_missing") {
      return {
        success: false,
        error: TAX_QUESTION_NEED_ATTENTION_MESSAGE,
        code: "tax_question_need_attention",
      };
    }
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
