"use client";

import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useForm, type UseFormRegisterReturn } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  createReviewSchema,
  type ReviewFormValues,
} from "@/lib/onboarding/review-schema";
import { CURRENT_FORM_CATALOG, type CatalogDeclaration } from "@/lib/onboarding/form-catalog";
import { submitReviewAction } from "@/app/onboarding/[resumeTokenId]/review/actions";
import { createDocumentDownloadUrlAction } from "@/app/onboarding/[resumeTokenId]/documents/actions";
import type { ReviewDraft } from "@/lib/applicants/review-service";
import type {
  ApplicantDocumentRecord,
  ApplicantDocumentStatus,
  DocumentCompletion,
  DocumentRequirementRecord,
} from "@/lib/applicants/document-service";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  isVisuallyRequired,
  outstandingDocumentRequirements,
} from "@/lib/onboarding/document-requirements";
import { ReviewSection } from "@/components/onboarding/review-section";
import { ReviewRow } from "@/components/onboarding/review-row";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import { Button } from "@/components/ui/button";
import { DocumentStatusIcon } from "@/components/ui/document-status-icon";

// storagePath embeds the applicant's raw UUID
// ('applicants/' || applicant_id || ...', see the documents migrations)
// and must never reach the browser — documents/page.tsx already strips
// it for the exact same reason (see ClientDocumentRecord there). Review
// needs the same treatment, so this file defines its own client-safe
// draft shape instead of using ReviewDraft verbatim as originally
// specified; see the ticket report for this deviation.
export type ReviewFormDocument = Omit<ApplicantDocumentRecord, "storagePath">;

export type ReviewFormDraft = Omit<ReviewDraft, "documents"> & {
  documents: {
    requirements: DocumentRequirementRecord[];
    documents: ReviewFormDocument[];
    completion: DocumentCompletion;
  };
};

type ReviewFormProps = {
  resumeTokenId: string;
  draft: ReviewFormDraft;
  /**
   * The questionnaire catalog this page was rendered from, computed on the server
   * when the page was built. It is sent back with the submission so that a
   * deployment between "page shown" and "Absenden" can never record a catalog
   * version other than the one the applicant is looking at.
   */
  formCatalog: { version: string; sha256: string };
};

// The three confirmations are rendered from the versioned catalog (the same text the
// submission snapshot records); this maps each catalog declaration to its form field.
const DECLARATION_FIELD: Record<string, keyof ReviewFormValues> = {
  "declaration.information_correct": "informationCorrect",
  "declaration.document_authenticity": "documentAuthenticityConfirmed",
  "declaration.privacy_notice": "privacyNoticeAcknowledged",
};

function declarationLabel(declaration: CatalogDeclaration): ReactNode {
  return declaration.wording_segments.map((segment, index) =>
    "t" in segment ? (
      <span key={index}>{segment.t}</span>
    ) : (
      <LegalLink key={index} href={segment.href}>
        {segment.link}
      </LegalLink>
    ),
  );
}

// Same literal string used by submitReviewAction (Ticket 5.9.3) — see
// that ticket's report for why it differs from the codebase's usual
// GENERIC_ERROR_MESSAGE. Not actually referenced here (submitReviewAction
// already returns it on failure), kept only as a readability anchor for
// the fallback branch below in case the action ever returns an empty
// error string.
const FALLBACK_ERROR_MESSAGE =
  "Die Angaben konnten nicht gespeichert werden. Bitte versuchen Sie es erneut.";

const ACTIVE_STATUSES = new Set<ApplicantDocumentStatus>([
  "pending_upload",
  "uploaded",
  "verified",
  "rejected",
]);
const DOWNLOADABLE_STATUSES = new Set<ApplicantDocumentStatus>(["uploaded", "verified", "rejected"]);

const DEFINITIONS_BY_TYPE = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition]),
);

function documentTypeLabel(documentType: string): string {
  return DEFINITIONS_BY_TYPE.get(documentType)?.label ?? documentType;
}

// Per this ticket's exact spec. Note: this differs from
// document-upload-row.tsx's own statusLabel() for "pending_upload"
// ("Upload noch nicht bestätigt" there vs. "Upload ausstehend" here) —
// see the ticket report for this wording discrepancy between the two
// tickets' instructions.
function documentStatusLabel(status: ApplicantDocumentStatus): string {
  switch (status) {
    case "pending_upload":
      return "Upload ausstehend";
    case "uploaded":
      return "Hochgeladen";
    case "verified":
      return "Geprüft";
    case "rejected":
      return "Abgelehnt";
    case "superseded":
      return "Ersetzt";
  }
}

// submittedAt is a full timestamptz (unlike the date-only values
// review-service.ts formats with deterministic string-splitting), so a
// Date object is safe here — there's a real time-of-day component to
// render, not just a calendar date at risk of timezone-shifting.
function formatSubmittedAt(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("de-DE", {
    dateStyle: "long",
    timeStyle: "short",
  }).format(date);
}

function LegalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
    >
      {children}
    </a>
  );
}

function DeclarationField({
  id,
  label,
  error,
  disabled,
  registration,
}: {
  id: string;
  label: ReactNode;
  error?: string;
  disabled: boolean;
  registration: UseFormRegisterReturn;
}) {
  const errorId = `${id}-error`;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          id={id}
          disabled={disabled}
          aria-required="true"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-brand-border text-brand-pink outline-none focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
          {...registration}
        />
        <label htmlFor={id} className="text-sm text-brand-charcoal">
          {label}
        </label>
      </div>
      {error && (
        <p id={errorId} className="text-sm text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}

function DocumentRequirementSummary({
  requirement,
  documents,
  onDownload,
  downloadingId,
  downloadErrors,
}: {
  requirement: DocumentRequirementRecord;
  documents: ReviewFormDocument[];
  onDownload: (documentId: string) => void;
  downloadingId: string | null;
  downloadErrors: Record<string, string | null>;
}) {
  return (
    <div className="rounded-lg border border-brand-border p-3 sm:p-4">
      <p className="font-medium text-brand-charcoal">{documentTypeLabel(requirement.documentType)}</p>
      {documents.length === 0 ? (
        <p className="mt-2 flex items-center gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          <DocumentStatusIcon status={null} />
          Kein Dokument hochgeladen.
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-3">
          {documents.map((document) => (
            <li key={document.id} className="flex flex-col gap-1 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words text-brand-charcoal">
                  {document.originalFilename}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-brand-muted">
                  <DocumentStatusIcon status={document.status} />
                  {documentStatusLabel(document.status)}
                </span>
              </div>
              {document.status === "rejected" && document.rejectionReason && (
                <p className="text-sm text-red-600">
                  Ablehnungsgrund: {document.rejectionReason}
                </p>
              )}
              {DOWNLOADABLE_STATUSES.has(document.status) && (
                <div>
                  <button
                    type="button"
                    onClick={() => onDownload(document.id)}
                    disabled={downloadingId === document.id}
                    className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    Herunterladen
                  </button>
                  {downloadErrors[document.id] && (
                    <p role="alert" className="mt-1 text-sm text-red-600">
                      {downloadErrors[document.id]}
                    </p>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ReviewForm({ resumeTokenId, draft, formCatalog }: ReviewFormProps) {
  const router = useRouter();
  const [serverError, setServerError] = useState<string | null>(null);
  // T6: set when the database refused the submission because the stored
  // employment answers need attention today (P0008), even though this page
  // looked submittable when it was loaded (New Year, a moved 18-month
  // window, another tab).
  const [employmentRefused, setEmploymentRefused] = useState<string | null>(null);
  // BANK-01: same pattern for the bank-details gate (P0004 bank_details_invalid).
  const [bankRefused, setBankRefused] = useState<string | null>(null);
  // Steuer-ID follow-up question unanswered (P0004 tax_id_other_employer_missing).
  const [taxRefused, setTaxRefused] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string | null>>({});

  // "Dokumente jetzt hochladen" (Mannheim pilot ticket): a one-way reveal
  // for the applicant's second, in-place chance to upload a document they
  // skipped earlier — reusing DocumentUploadRow (and its real actions)
  // directly rather than a separate upload backend. Purely additive to
  // the existing "Bearbeiten" link, which still navigates to the full
  // Documents page unchanged.
  const [showInlineUpload, setShowInlineUpload] = useState(false);

  const isSubmittedState = draft.applicant.status === "submitted";
  const isFinalState = draft.applicant.status === "completed" || draft.applicant.status === "archived";
  const isReadOnly = isSubmittedState || isFinalState;

  // T2: in-progress applicants who must revisit Beschäftigung (incomplete
  // answers, a previous year's short-term answer, or a drifted 18-month
  // period) are sent back to Beschäftigung before they can submit. This
  // flag is guidance only (review-service.ts never sets it for
  // submitted/completed/archived applicants); the authority is
  // submit_applicant_onboarding (T6), see employmentRefused below.
  const employmentBlocksSubmit = !isReadOnly && draft.employmentNeedsAttention;
  const employmentHref = `/onboarding/${resumeTokenId}/employment`;

  // BANK-01: in-progress applicants whose stored account holder is missing or
  // blank, or whose IBAN is missing or invalid, are sent back to the bank
  // step (guidance only; the authority is submit_applicant_onboarding).
  const bankBlocksSubmit = !isReadOnly && draft.bankNeedsAttention;
  const bankHref = `/onboarding/${resumeTokenId}/bank-tax`;

  // The Steuer-ID follow-up question has no answer yet (stored NULL, never Nein): the same
  // step answers it. Guidance only; the authority is submit_applicant_onboarding.
  const taxBlocksSubmit = !isReadOnly && draft.taxQuestionNeedsAttention;

  const reviewSchema = useMemo(
    () => createReviewSchema(draft.hasQualifyingDocument),
    [draft.hasQualifyingDocument],
  );

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ReviewFormValues>({
    resolver: zodResolver(reviewSchema),
    defaultValues: {
      informationCorrect: draft.declarations.informationCorrect,
      privacyNoticeAcknowledged: draft.declarations.privacyNoticeAcknowledged,
      documentAuthenticityConfirmed: draft.hasQualifyingDocument
        ? draft.declarations.documentAuthenticityConfirmed
        : false,
    },
  });

  const onSubmit = async (values: ReviewFormValues) => {
    if (employmentBlocksSubmit || bankBlocksSubmit || taxBlocksSubmit) return;
    setServerError(null);
    setEmploymentRefused(null);
    setBankRefused(null);
    setTaxRefused(null);
    const result = await submitReviewAction(resumeTokenId, values, {
      formVersion: formCatalog.version,
      catalogSha256: formCatalog.sha256,
      // What this page showed about the bank; the database refuses if it changed since.
      reviewedAccountSha256: draft.reviewedBank.accountSha256,
      reviewedBankSha256: draft.reviewedBank.bankSha256,
    });
    if (!result.success) {
      if (result.code === "form_outdated" || result.code === "review_outdated") {
        // The form (or the bank information) changed since this page was loaded: reload so the
        // applicant sees - and confirms - what is current before submitting.
        setServerError(result.error);
        router.refresh();
        return;
      }
      if (result.code === "bank_details_need_attention") {
        setBankRefused(result.error);
        // Re-derive bankNeedsAttention from the database, like the
        // employment refusal below.
        router.refresh();
        return;
      }
      if (result.code === "tax_question_need_attention") {
        setTaxRefused(result.error);
        router.refresh();
        return;
      }
      if (result.code === "employment_needs_attention") {
        setEmploymentRefused(result.error);
        // Re-derive employmentNeedsAttention from the database so the page
        // no longer claims everything is valid.
        router.refresh();
        return;
      }
      setServerError(result.error || FALLBACK_ERROR_MESSAGE);
      return;
    }
    // Never fabricate the submitted state from this response — refresh
    // re-runs the Server Component, which re-loads ReviewDraft from the
    // database (draft.applicant.status is what actually flips the UI to
    // the confirmation state below).
    router.refresh();
  };

  async function handleDownload(documentId: string) {
    setDownloadErrors((prev) => ({ ...prev, [documentId]: null }));
    setDownloadingId(documentId);

    // Opened synchronously, inside this click handler's own user-gesture
    // window — same reasoning as document-upload-row.tsx's
    // handleDownload (some browsers block a post-await window.open()).
    const downloadTab = window.open("", "_blank", "noopener,noreferrer");

    const result = await createDocumentDownloadUrlAction(resumeTokenId, { documentId });
    setDownloadingId(null);

    if (!result.success) {
      downloadTab?.close();
      setDownloadErrors((prev) => ({ ...prev, [documentId]: result.error }));
      return;
    }

    if (downloadTab) {
      downloadTab.location.assign(result.signedUrl);
    } else {
      window.location.assign(result.signedUrl);
    }
  }

  // isVisuallyRequired (Ticket 5.13.1) — not raw requirement.isRequired
  // — so school_certificate/university_enrollment_certificate land
  // under "Erforderliche Dokumente" whenever applicable, matching their
  // badge on Employment/Documents, even though they stay functionally
  // optional (is_required is still false; missing them never blocks
  // Review or final submission).
  const requiredRequirements = draft.documents.requirements.filter(isVisuallyRequired);
  const optionalRequirements = draft.documents.requirements.filter(
    (requirement) => !isVisuallyRequired(requirement),
  );

  function activeDocumentsFor(requirementId: string): ReviewFormDocument[] {
    return draft.documents.documents.filter(
      (document) => document.requirementId === requirementId && ACTIVE_STATUSES.has(document.status),
    );
  }

  // Exactly the requirements the new "Dokumente jetzt hochladen" panel
  // has anything to offer for: currently-applicable (draft.documents.
  // requirements is never filtered further — same set the read-only
  // summary above already renders) and missing an active document. A
  // requirement that already has one shows in the read-only summary
  // instead — never a redundant upload control here.
  const missingRequirements = draft.documents.requirements.filter(
    (requirement) => activeDocumentsFor(requirement.id).length === 0,
  );

  function handleInlineDocumentsChanged() {
    router.refresh();
  }

  // "Zusätzliche Dokumente" (Ticket 5.11.9A) only ever holds optional,
  // currently-applicable requirements. As of Ticket 5.13.1 that set is
  // structurally empty — school_certificate/university_enrollment_
  // certificate (the only optional types in the active catalog) now
  // count as isVisuallyRequired above and no longer reach
  // optionalRequirements, so this section renders nothing. Left in
  // place deliberately: out of scope for Ticket 5.13.1, which does not
  // touch this section.
  const uploadedOptionalRequirements = optionalRequirements.filter(
    (requirement) => activeDocumentsFor(requirement.id).length > 0,
  );

  const formattedSubmittedAt = formatSubmittedAt(draft.applicant.submittedAt);

  // P1-B: what is still missing, by the same definition the reminder job
  // uses — submitting is allowed regardless, but the applicant is told
  // plainly what is outstanding, both before and after submitting.
  const outstandingRequirements = outstandingDocumentRequirements(
    draft.documents.requirements,
    draft.documents.documents,
  );
  const canSupplyOutstandingNow = outstandingRequirements.some(
    (requirement) => requirement.openForPostSubmissionReupload,
  );

  // The confirmations the applicant is shown: exactly the declarations of the catalog version
  // this page was rendered for, in catalog order. One that only applies with an uploaded
  // document is shown only then (the server decides the same way when it records the answer).
  const presentedDeclarations = CURRENT_FORM_CATALOG.declarations.filter(
    (declaration) => declaration.presented_when === "always" || draft.hasQualifyingDocument,
  );

  function renderDeclaration(declaration: CatalogDeclaration) {
    const field = DECLARATION_FIELD[declaration.id];
    const checkbox = (
      <DeclarationField
        key={declaration.id}
        id={field}
        label={declarationLabel(declaration)}
        error={errors[field]?.message}
        disabled={isSubmitting}
        registration={register(field)}
      />
    );
    if (!declaration.group_heading) {
      return checkbox;
    }
    return (
      <section key={declaration.id} className="flex flex-col gap-4 rounded-xl border border-brand-border p-4 sm:p-5">
        <div>
          <h2 className="text-base font-semibold text-brand-charcoal">{declaration.group_heading}</h2>
          {declaration.group_help && <p className="mt-1 text-sm text-brand-muted">{declaration.group_help}</p>}
        </div>
        {checkbox}
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Prüfen und absenden</h1>

      {isFinalState && (
        <div className="rounded-xl border border-brand-border bg-brand-bg-secondary p-4 sm:p-5">
          <p className="text-sm font-medium text-brand-charcoal">
            Ihre Angaben wurden bereits übermittelt und werden derzeit bearbeitet.
          </p>
        </div>
      )}

      {draft.sections.map((section) => (
        <ReviewSection
          key={section.id}
          title={section.title}
          editHref={section.editHref}
          editable={!isReadOnly}
        >
          {section.id === "employment" && employmentBlocksSubmit && (
            <div
              role="status"
              className="flex flex-col items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800"
            >
              <p>
                <span className="font-medium">Bitte ergänzen bzw. aktualisieren:</span> Ihre
                Beschäftigungsangaben sind unvollständig oder müssen aktualisiert werden. Bitte prüfen
                Sie den Schritt Beschäftigung, bevor Sie Ihre Angaben absenden.
              </p>
              <Link
                href={employmentHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Beschäftigungsangaben ergänzen
              </Link>
            </div>
          )}
          {section.id === "bank-tax" && bankBlocksSubmit && (
            <div
              role="status"
              className="flex flex-col items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800"
            >
              <p>
                <span className="font-medium">Bitte ergänzen:</span> Für das Absenden sind ein
                Kontoinhaber und eine gültige IBAN erforderlich.
              </p>
              <Link
                href={bankHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Bankangaben ergänzen
              </Link>
            </div>
          )}
          {section.id === "bank-tax" && taxBlocksSubmit && (
            <div
              role="status"
              className="flex flex-col items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800"
            >
              <p>
                <span className="font-medium">Bitte ergänzen:</span> Für das Absenden ist die
                Angabe erforderlich, ob Sie Ihre Steuer-ID bei einem anderen Arbeitgeber abgegeben
                haben.
              </p>
              <Link
                href={bankHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Steuerangaben ergänzen
              </Link>
            </div>
          )}
          <dl className="divide-y divide-brand-border">
            {section.rows.map((row) => (
              <ReviewRow key={row.label} label={row.label} value={row.value} />
            ))}
          </dl>
        </ReviewSection>
      ))}

      <ReviewSection
        title="Dokumente"
        editHref={`/onboarding/${resumeTokenId}/documents`}
        editable={!isReadOnly}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-brand-muted">
            {draft.documents.completion.completedRequiredCount} von{" "}
            {draft.documents.completion.requiredCount} erforderlichen Dokumenten hochgeladen.
          </p>
          {!isReadOnly && outstandingRequirements.length > 0 && (
            <div className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              <p className="font-medium">Noch fehlende Dokumente:</p>
              <ul className="mt-1 list-disc pl-5">
                {outstandingRequirements.map((requirement) => (
                  <li key={requirement.id}>{documentTypeLabel(requirement.documentType)}</li>
                ))}
              </ul>
              <p className="mt-2">
                Sie können Ihre Angaben trotzdem jetzt absenden. Fehlende Dokumente können Sie später
                nachreichen – wir melden uns dazu per E-Mail.
              </p>
            </div>
          )}

          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold text-brand-charcoal">Erforderliche Dokumente</h3>
            {requiredRequirements.map((requirement) => (
              <DocumentRequirementSummary
                key={requirement.id}
                requirement={requirement}
                documents={activeDocumentsFor(requirement.id)}
                onDownload={handleDownload}
                downloadingId={downloadingId}
                downloadErrors={downloadErrors}
              />
            ))}
          </div>

          {uploadedOptionalRequirements.length > 0 && (
            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-semibold text-brand-charcoal">Zusätzliche Dokumente</h3>
              {uploadedOptionalRequirements.map((requirement) => (
                <DocumentRequirementSummary
                  key={requirement.id}
                  requirement={requirement}
                  documents={activeDocumentsFor(requirement.id)}
                  onDownload={handleDownload}
                  downloadingId={downloadingId}
                  downloadErrors={downloadErrors}
                />
              ))}
            </div>
          )}

          {!isReadOnly && !showInlineUpload && (
            <div>
              <Button
                type="button"
                variant="secondary"
                className="px-3 py-1.5 text-xs"
                onClick={() => setShowInlineUpload(true)}
              >
                Dokumente jetzt hochladen
              </Button>
            </div>
          )}

          {!isReadOnly && showInlineUpload && (
            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-semibold text-brand-charcoal">Dokumente jetzt hochladen</h3>
              {missingRequirements.length === 0 ? (
                <p className="text-sm text-brand-muted">
                  Alle relevanten Dokumente wurden bereits hochgeladen.
                </p>
              ) : (
                missingRequirements.map((requirement) => (
                  <DocumentUploadRow
                    key={requirement.id}
                    resumeTokenId={resumeTokenId}
                    requirement={requirement}
                    activeDocuments={activeDocumentsFor(requirement.id)}
                    onDocumentsChanged={handleInlineDocumentsChanged}
                    readOnly={false}
                  />
                ))
              )}
            </div>
          )}
        </div>
      </ReviewSection>

      {isSubmittedState && (
        <div className="rounded-xl border border-brand-border bg-brand-bg-secondary p-4 sm:p-5">
          <h2 className="text-base font-semibold text-brand-charcoal">
            Vielen Dank. Ihre Angaben wurden erfolgreich übermittelt.
          </h2>
          <p className="mt-2 text-sm text-brand-muted">
            Das PowerPeople-Team prüft Ihre Angaben und meldet sich bei Ihnen, falls noch
            Informationen oder Dokumente benötigt werden.
          </p>
          {formattedSubmittedAt && (
            <p className="mt-2 text-sm text-brand-muted">Eingereicht am {formattedSubmittedAt} Uhr.</p>
          )}
          {outstandingRequirements.length > 0 && (
            <div className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              <p className="font-medium">Folgende Dokumente fehlen noch:</p>
              <ul className="mt-1 list-disc pl-5">
                {outstandingRequirements.map((requirement) => (
                  <li key={requirement.id}>{documentTypeLabel(requirement.documentType)}</li>
                ))}
              </ul>
              <p className="mt-2">
                {canSupplyOutstandingNow
                  ? "Sie können diese Dokumente jetzt nachreichen."
                  : "Sobald wir diese Dokumente benötigen, senden wir Ihnen per E-Mail einen Link zum Hochladen."}
              </p>
              {canSupplyOutstandingNow && (
                <Link
                  href={`/onboarding/${resumeTokenId}/documents`}
                  className="mt-2 inline-block font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
                >
                  Dokumente nachreichen
                </Link>
              )}
            </div>
          )}
        </div>
      )}

      {!isReadOnly && (
        <form onSubmit={handleSubmit(onSubmit)} noValidate className="flex flex-col gap-5">
          {presentedDeclarations.map(renderDeclaration)}

          {serverError && (
            <p role="alert" className="text-sm text-red-600">
              {serverError}
            </p>
          )}

          {employmentRefused !== null && (
            <p role="alert" className="flex flex-col items-start gap-1 text-sm text-red-600">
              <span>{employmentRefused}</span>
              <Link
                href={employmentHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Zur Beschäftigung
              </Link>
            </p>
          )}

          {bankRefused !== null && (
            <p role="alert" className="flex flex-col items-start gap-1 text-sm text-red-600">
              <span>{bankRefused}</span>
              <Link
                href={bankHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Zu den Bankangaben
              </Link>
            </p>
          )}

          {taxRefused !== null && (
            <p role="alert" className="flex flex-col items-start gap-1 text-sm text-red-600">
              <span>{taxRefused}</span>
              <Link
                href={bankHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Zu den Steuerangaben
              </Link>
            </p>
          )}

          {bankBlocksSubmit && bankRefused === null && (
            <p className="text-sm text-amber-800">
              Absenden ist erst möglich, wenn Ihre{" "}
              <Link
                href={bankHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Bankangaben
              </Link>{" "}
              vollständig sind.
            </p>
          )}

          {taxBlocksSubmit && taxRefused === null && (
            <p className="text-sm text-amber-800">
              Absenden ist erst möglich, wenn Sie die Frage zur Steuer-ID in den{" "}
              <Link
                href={bankHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Steuerangaben
              </Link>{" "}
              beantwortet haben.
            </p>
          )}

          {employmentBlocksSubmit && employmentRefused === null && (
            <p className="text-sm text-amber-800">
              Absenden ist erst möglich, wenn Ihre{" "}
              <Link
                href={employmentHref}
                className="font-medium text-brand-pink underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
              >
                Beschäftigungsangaben
              </Link>{" "}
              vollständig sind.
            </p>
          )}

          <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
            <Link
              href={`/onboarding/${resumeTokenId}/documents`}
              className="text-center text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
            >
              Zurück
            </Link>
            <Button
              type="submit"
              disabled={isSubmitting || employmentBlocksSubmit || bankBlocksSubmit || taxBlocksSubmit}
              className="w-full sm:w-auto"
            >
              {isSubmitting ? "Wird übermittelt …" : "Angaben verbindlich absenden"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
