"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type {
  DocumentRequirementRecord,
  DocumentCompletion,
} from "@/lib/applicants/document-service";
import {
  completeDocumentsStepAction,
  completeNachreichungAction,
} from "@/app/onboarding/[resumeTokenId]/documents/actions";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import { Button } from "@/components/ui/button";
import {
  DOCUMENT_REQUIREMENT_DEFINITIONS,
  outstandingDocumentRequirements,
} from "@/lib/onboarding/document-requirements";
import type { NachreichungState } from "@/lib/applicants/document-service";

// Client-facing document shape: identical to ApplicantDocumentRecord
// minus storagePath. storagePath is never sent to the browser on page
// load — the only path/token the client ever sees comes from a fresh,
// single-use prepareDocumentUploadAction response.
export type ClientDocumentRecord = {
  id: string;
  requirementId: string | null;
  documentType: string;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  status: "pending_upload" | "uploaded" | "verified" | "rejected" | "superseded";
  uploadedAt: string;
  verifiedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  side?: "front" | "back" | null;
};

type DocumentsFormProps = {
  resumeTokenId: string;
  applicantStatus: string;
  initialRequirements: DocumentRequirementRecord[];
  initialDocuments: ClientDocumentRecord[];
  initialCompletion: DocumentCompletion;
  /** Submitted applicant with an open request only; null otherwise (or if it could not be loaded). */
  nachreichung?: NachreichungState | null;
};

const DOCUMENT_LABELS = new Map(
  DOCUMENT_REQUIREMENT_DEFINITIONS.map((definition) => [definition.documentType, definition.label]),
);

// pending_upload/uploaded/verified/rejected are shown in the ordinary
// active list; superseded is deliberately excluded (Ticket 5.8.6 §13).
const ACTIVE_STATUSES = new Set(["pending_upload", "uploaded", "verified", "rejected"]);

// Same three read-only statuses Review already treats as final (Ticket
// 5.9.4's ReviewForm) — mutation RPCs reject anything but 'in_progress'
// (assert_applicant_in_progress), so this is purely a UI reflection of
// backend rules that already exist, not a new access rule.
const READ_ONLY_STATUSES = new Set(["submitted", "completed", "archived"]);

export function DocumentsForm({
  resumeTokenId,
  applicantStatus,
  initialRequirements,
  initialDocuments,
  initialCompletion,
  nachreichung = null,
}: DocumentsFormProps) {
  const router = useRouter();
  const isReadOnly = READ_ONLY_STATUSES.has(applicantStatus);

  const [footerError, setFooterError] = useState<string | null>(null);
  const [isCompleting, setIsCompleting] = useState(false);

  // No local copy of requirements/documents/completion is kept: this
  // component never mutates that data optimistically, so the props
  // themselves are the render source. router.refresh() re-runs the
  // Server Component page, which re-fetches loadApplicantDocumentsDraft
  // and passes fresh props straight back down — the database/service
  // layer stays the sole authority. Local, row-scoped state (upload
  // progress, in-flight busy flags) lives inside DocumentUploadRow
  // itself and is unaffected by this.
  const requirements = initialRequirements;
  const documents = initialDocuments;
  const completion = initialCompletion;

  function handleDocumentsChanged() {
    router.refresh();
  }

  // openForPostSubmissionReupload (Mannheim pilot ticket): a normally-
  // inline-managed, non-required type reaches this page at all only
  // once page.tsx's own filter has already let it through for exactly
  // this reason, so including it here too is safe and correct — it is
  // never true for an in_progress applicant.
  const requiredRequirements = requirements.filter(
    (requirement) => requirement.isRequired || requirement.openForPostSubmissionReupload,
  );

  function activeDocumentsFor(requirementId: string): ClientDocumentRecord[] {
    return documents.filter(
      (document) => document.requirementId === requirementId && ACTIVE_STATUSES.has(document.status),
    );
  }

  // Nachreichung visit (submitted applicant with requested documents).
  // Uploading a file never ends the visit: the applicant ends it
  // explicitly with "Fertig", which is allowed with only some of the
  // requested documents supplied. Whether the visit is finished comes
  // from the database (nachreichung.finished), never from the mere
  // presence of uploaded files — so the thank-you state does not appear
  // after an upload or on a plain page load.
  const requestedRequirements = requirements.filter((requirement) => requirement.openForPostSubmissionReupload);
  const hasRequestedRequirements = isReadOnly && requestedRequirements.length > 0;
  const stillOutstanding = hasRequestedRequirements
    ? outstandingDocumentRequirements(
        requestedRequirements.map((requirement) => ({ ...requirement, isRequired: true })),
        documents,
      )
    : [];
  const isFinished = hasRequestedRequirements && nachreichung?.finished === true;
  // Fertig is valid with 0, some or all requested documents uploaded.
  const canFinish = hasRequestedRequirements && nachreichung !== null && !isFinished;
  const suppliedNothing = stillOutstanding.length === requestedRequirements.length;

  const [isFinishing, setIsFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);

  async function handleFinish() {
    if (isFinishing) {
      return;
    }
    setFinishError(null);
    setIsFinishing(true);
    const result = await completeNachreichungAction(resumeTokenId);
    if (!result.success) {
      setIsFinishing(false);
      setFinishError(result.error);
      return;
    }
    // The server-rendered state (finished) becomes the source of truth.
    router.refresh();
    setIsFinishing(false);
  }

  async function handleComplete() {
    setFooterError(null);
    setIsCompleting(true);
    const result = await completeDocumentsStepAction(resumeTokenId);
    setIsCompleting(false);

    if (!result.success) {
      setFooterError(result.error);
      return;
    }

    router.push(`/onboarding/${resumeTokenId}/review`);
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Dokumente</h1>

      {isFinished && (
        <div role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-800">
          <p className="font-medium">
            {suppliedNothing
              ? "Vielen Dank! Wir haben Ihre Rückmeldung erhalten."
              : "Vielen Dank! Wir haben Ihre hochgeladenen Dokumente erhalten."}
          </p>
          {stillOutstanding.length === 0 ? (
            <p className="mt-1">
              Das PowerPeople-Team prüft Ihre Dokumente und meldet sich bei Ihnen, falls noch etwas benötigt wird.
            </p>
          ) : (
            <p className="mt-1">
              Noch ausstehend:{" "}
              {stillOutstanding
                .map((requirement) => DOCUMENT_LABELS.get(requirement.documentType) ?? requirement.documentType)
                .join(", ")}
              . Sie können {stillOutstanding.length === 1 ? "dieses Dokument" : "diese Dokumente"} später nachreichen;
              PowerPeople meldet sich bei Bedarf erneut bei Ihnen.
            </p>
          )}
        </div>
      )}
      {hasRequestedRequirements && !isFinished && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Diese Bewerbung wurde bereits eingereicht. Sie können nur die unten gekennzeichneten, angeforderten
          Dokumente hochladen — alle anderen Angaben bleiben unverändert.
        </p>
      )}
      {isReadOnly && !hasRequestedRequirements && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Diese Bewerbung wurde bereits eingereicht. Änderungen an Dokumenten sind nicht mehr möglich.
        </p>
      )}

      <p className="text-sm text-brand-muted">
        {completion.isComplete
          ? "Alle erforderlichen Dokumente wurden hochgeladen."
          : `${completion.completedRequiredCount} von ${completion.requiredCount} erforderlichen Dokumenten hochgeladen. Fehlende Dokumente können Sie auch später noch nachreichen.`}
      </p>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold text-brand-charcoal">Erforderliche Dokumente</h2>
        {requiredRequirements.map((requirement) => (
          <DocumentUploadRow
            key={requirement.id}
            resumeTokenId={resumeTokenId}
            requirement={requirement}
            activeDocuments={activeDocumentsFor(requirement.id)}
            onDocumentsChanged={handleDocumentsChanged}
            readOnly={isReadOnly && !requirement.openForPostSubmissionReupload}
          />
        ))}
      </section>

      {canFinish && (
        <div className="flex flex-col gap-2 rounded-lg border border-brand-border bg-white p-4">
          <p className="text-sm text-brand-muted">
            Sie müssen nicht alle angeforderten Dokumente hochladen. Klicken Sie auf „Fertig“, wenn Sie alle
            Dokumente hochgeladen haben, die Sie jetzt einreichen möchten — auch wenn das noch keines ist.
          </p>
          {finishError && (
            <p role="alert" className="text-sm text-red-600">
              {finishError}
            </p>
          )}
          <Button type="button" onClick={handleFinish} disabled={isFinishing} className="w-full sm:w-auto sm:self-end">
            Fertig
          </Button>
        </div>
      )}

      {!isReadOnly && (
        <>
          {footerError && (
            <p role="alert" className="text-sm text-red-600">
              {footerError}
            </p>
          )}

          <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
            <Link
              href={`/onboarding/${resumeTokenId}/additional-info`}
              className="text-center text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
            >
              Zurück
            </Link>
            <Button
              type="button"
              onClick={handleComplete}
              disabled={isCompleting}
              className="w-full sm:w-auto"
            >
              Speichern und weiter
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
