"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { RejectDocumentDialog } from "@/components/office/reject-document-dialog";
import {
  rejectDocumentAction,
  requestDocumentDownloadAction,
  retryRejectionNotificationAction,
  verifyDocumentAction,
} from "@/app/office/(dashboard)/applicants/[applicantId]/actions";
import type { OfficeReviewedDocumentState } from "@/lib/office/document-review-service";

type DocumentStatus = "pending_upload" | "uploaded" | "verified" | "rejected" | "superseded";

type DocumentActionsProps = {
  applicantId: string;
  documentId: string | null;
  status: DocumentStatus | null;
  /**
   * Called with the committed state after a successful verify/reject, so
   * the row can show it immediately (see ReviewableDocumentRow). Never
   * called for a failed action.
   */
  onReviewed?: (document: OfficeReviewedDocumentState) => void;
  /**
   * Server-rendered: this rejected document's email to the applicant
   * failed (or its send attempt went stale) and can be retried.
   */
  notificationUnsent?: boolean;
};

const NOTIFICATION_FAILED_MESSAGE =
  "Die Nachreichung ist freigeschaltet, aber die E-Mail an die Bewerber:in konnte nicht gesendet werden.";
const NOTIFICATION_SENT_MESSAGE = "E-Mail mit Nachreichungs-Link an die Bewerber:in gesendet.";

/**
 * Öffnen/Prüfen/Ablehnen — the only interactive piece of an otherwise
 * server-rendered document row (same "small client island" pattern as
 * components/office/sort-button.tsx). Prüfen/Ablehnen are only offered
 * for a document currently in the 'uploaded' state; nothing is offered
 * at all when there's no document yet (documentId/status both null —
 * "not yet uploaded" placeholder rows). 'pending_upload' can never be
 * opened either — it was never confirmed, so its Storage object isn't
 * guaranteed to exist/match (see document-review-service.ts's own
 * DOWNLOADABLE_STATUSES). Nothing here updates the row optimistically:
 * only after a successful verify/reject is the committed state (returned
 * by the Server Action) handed to onReviewed, and router.refresh() is
 * still requested for the rest of the page.
 */
export function DocumentActions({
  applicantId,
  documentId,
  status,
  onReviewed,
  notificationUnsent = false,
}: DocumentActionsProps) {
  const router = useRouter();
  const [isDownloading, setIsDownloading] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [isRejectDialogOpen, setRejectDialogOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [isRejecting, setIsRejecting] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);

  // Learned from an action in this session; wins over the server-rendered
  // flag until newer server data arrives with a different value.
  const [retryNeededOverride, setRetryNeededOverride] = useState<boolean | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (!documentId || !status) {
    return null;
  }

  const canDownload = status !== "pending_upload";
  const canReview = status === "uploaded";
  const canRetryNotification = status === "rejected" && (retryNeededOverride ?? notificationUnsent);

  async function handleDownload() {
    setActionError(null);
    setIsDownloading(true);

    // Opened synchronously, inside the click handler, before any await —
    // a browser only treats window.open() as a trusted, non-popup-
    // blocked navigation when it happens as a direct, uninterrupted
    // consequence of the user's gesture. Awaiting the Server Action
    // first and calling window.open() afterward loses that context: the
    // window still opens, but Chromium silently refuses to navigate it
    // (confirmed empirically against a real browser in E2E, not merely
    // a theoretical concern). Opening a blank tab immediately and only
    // setting its location once the signed URL is ready is the standard
    // fix for exactly this async-then-open pattern.
    //
    // Deliberately NOT passing "noopener"/"noreferrer" as window
    // features here: per the WHATWG spec (and confirmed empirically
    // against real Chromium, not just docs), window.open() returns null
    // when either is set, which would make the popup impossible to
    // navigate later — exactly the bug this two-step pattern exists to
    // avoid. Severing window.opener manually below gets the same
    // reverse-tabnabbing protection without losing the handle.
    const popup = window.open("", "_blank");
    if (popup) {
      popup.opener = null;
    }

    const result = await requestDocumentDownloadAction(applicantId, documentId!);
    setIsDownloading(false);
    if (!result.success) {
      setActionError(result.error);
      popup?.close();
      return;
    }
    if (popup) {
      popup.location.href = result.signedUrl;
    }
  }

  async function handleVerify() {
    setActionError(null);
    setIsVerifying(true);
    const result = await verifyDocumentAction(applicantId, documentId!);
    setIsVerifying(false);
    if (!result.success) {
      setActionError(result.error);
      return;
    }
    onReviewed?.(result.document);
    // Secondary, server-rendered parts of the page (e.g. document
    // history) still come from a refresh; the row's own status and
    // controls no longer depend on it.
    router.refresh();
  }

  function openRejectDialog() {
    setRejectReason("");
    setRejectError(null);
    setRejectDialogOpen(true);
  }

  function closeRejectDialog() {
    setRejectDialogOpen(false);
  }

  async function handleReject() {
    setRejectError(null);
    setIsRejecting(true);
    const result = await rejectDocumentAction(applicantId, documentId!, rejectReason);
    setIsRejecting(false);
    if (!result.success) {
      setRejectError(result.error);
      return;
    }
    setRejectDialogOpen(false);
    setRejectReason("");
    if (result.notification === "failed") {
      setRetryNeededOverride(true);
      setNotice(null);
    } else {
      setRetryNeededOverride(false);
      setNotice(result.notification === "sent" ? NOTIFICATION_SENT_MESSAGE : null);
    }
    onReviewed?.(result.document);
    router.refresh();
  }

  async function handleRetryNotification() {
    setActionError(null);
    setIsRetrying(true);
    const result = await retryRejectionNotificationAction(applicantId, documentId!);
    setIsRetrying(false);
    if (!result.success) {
      setActionError(result.error);
      return;
    }
    if (result.notification === "failed") {
      setRetryNeededOverride(true);
      setActionError("Die E-Mail konnte erneut nicht gesendet werden. Bitte versuchen Sie es später noch einmal.");
      return;
    }
    setRetryNeededOverride(false);
    setNotice(result.notification === "sent" ? NOTIFICATION_SENT_MESSAGE : null);
    router.refresh();
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex flex-wrap justify-end gap-2">
        {canDownload && (
          <Button type="button" variant="secondary" onClick={handleDownload} disabled={isDownloading}>
            {isDownloading ? "Öffnen…" : "Öffnen"}
          </Button>
        )}
        {canReview && (
          <>
            <Button type="button" onClick={handleVerify} disabled={isVerifying}>
              {isVerifying ? "Wird geprüft…" : "Als geprüft markieren"}
            </Button>
            <Button type="button" variant="secondary" onClick={openRejectDialog} disabled={isVerifying}>
              Ablehnen
            </Button>
          </>
        )}
      </div>
      {canRetryNotification && (
        <>
          <p role="status" className="text-right text-sm text-amber-700">
            {NOTIFICATION_FAILED_MESSAGE}
          </p>
          <Button type="button" variant="secondary" onClick={handleRetryNotification} disabled={isRetrying}>
            {isRetrying ? "Wird gesendet…" : "E-Mail erneut senden"}
          </Button>
        </>
      )}
      {notice && !canRetryNotification && (
        <p role="status" className="text-right text-sm text-emerald-700">
          {notice}
        </p>
      )}
      {actionError && (
        <p role="alert" className="text-sm text-red-600">
          {actionError}
        </p>
      )}
      <RejectDocumentDialog
        documentId={documentId}
        open={isRejectDialogOpen}
        reason={rejectReason}
        onReasonChange={setRejectReason}
        onCancel={closeRejectDialog}
        onSubmit={handleReject}
        isSubmitting={isRejecting}
        error={rejectError}
      />
    </div>
  );
}
