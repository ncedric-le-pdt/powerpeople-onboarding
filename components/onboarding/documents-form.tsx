"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type {
  DocumentRequirementRecord,
  DocumentCompletion,
} from "@/lib/applicants/document-service";
import { completeDocumentsStepAction } from "@/app/onboarding/[resumeTokenId]/documents/actions";
import { DocumentUploadRow } from "@/components/onboarding/document-upload-row";
import { Button } from "@/components/ui/button";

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
};

type DocumentsFormProps = {
  resumeTokenId: string;
  initialRequirements: DocumentRequirementRecord[];
  initialDocuments: ClientDocumentRecord[];
  initialCompletion: DocumentCompletion;
};

// pending_upload/uploaded/verified/rejected are shown in the ordinary
// active list; superseded is deliberately excluded (Ticket 5.8.6 §13).
const ACTIVE_STATUSES = new Set(["pending_upload", "uploaded", "verified", "rejected"]);

export function DocumentsForm({
  resumeTokenId,
  initialRequirements,
  initialDocuments,
  initialCompletion,
}: DocumentsFormProps) {
  const router = useRouter();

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

  const requiredRequirements = requirements.filter((requirement) => requirement.isRequired);
  const optionalRequirements = requirements.filter((requirement) => !requirement.isRequired);

  function activeDocumentsFor(requirementId: string): ClientDocumentRecord[] {
    return documents.filter(
      (document) => document.requirementId === requirementId && ACTIVE_STATUSES.has(document.status),
    );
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

    // Option B (see Ticket 5.8.6 report): the Review page does not exist
    // yet, so navigation there is deliberately deferred to the Review
    // integration ticket rather than sending applicants to a guaranteed
    // 404. completeDocumentsStepAction is still fully exercised here —
    // current_step advances to 7 exactly as it will once Review exists.
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-xl font-bold text-brand-charcoal sm:text-2xl">Dokumente</h1>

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
          />
        ))}
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-base font-semibold text-brand-charcoal">Optionale Dokumente</h2>
        {optionalRequirements.map((requirement) => (
          <DocumentUploadRow
            key={requirement.id}
            resumeTokenId={resumeTokenId}
            requirement={requirement}
            activeDocuments={activeDocumentsFor(requirement.id)}
            onDocumentsChanged={handleDocumentsChanged}
          />
        ))}
      </section>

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
          Speichern
        </Button>
      </div>
    </div>
  );
}
