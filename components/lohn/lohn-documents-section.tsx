"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { RejectDocumentDialog } from "@/components/office/reject-document-dialog";
import {
  checkDocumentAction,
  rejectDocumentAction,
  requestDocumentDownloadAction,
  retryRejectionNotificationAction,
} from "@/app/lohn/(dashboard)/applicants/[applicantId]/actions";
import { formatDocumentTypeLabel } from "@/lib/office/applicant-detail-labels";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import { isUncheckedReviewDocument } from "@/lib/lohn/document-review-state";
import { ReceiptLinks } from "@/components/receipt/receipt-links";
import { describeReceiptStatus, RECEIPT_TONE_STYLES } from "@/components/receipt/receipt-status";
import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";
import type { LohnReviewDocument, LohnReviewProgress } from "@/lib/lohn/review-service";

type LohnDocumentsSectionProps = {
  applicantId: string;
  documents: LohnReviewDocument[];
  progress: LohnReviewProgress;
  /** Einreichungsnachweis (read-only); null when it could not be loaded. Shown first. */
  receipt?: SubmissionReceiptView | null;
};

const OFFICE_STATUS_LABELS: Record<LohnReviewDocument["status"], string> = {
  uploaded: "Hochgeladen, von Office noch nicht geprüft",
  verified: "Von Office geprüft",
  rejected: "Abgelehnt",
  superseded: "Ersetzt",
};

const BRANCH_NOTICE_MESSAGE = "Der Ablehnungsgrund wird auch an die zuständige Niederlassung weitergeleitet.";
const NOTIFICATION_SENT_MESSAGE = "E-Mail mit Nachreichungs-Link an die Bewerber:in gesendet.";
const NOTIFICATION_FAILED_MESSAGE =
  "Die Nachreichung ist freigeschaltet, aber die E-Mail an die Bewerber:in konnte nicht gesendet werden.";

type Override = Partial<
  Pick<LohnReviewDocument, "status" | "lohnDecision" | "lohnDecisionReason" | "notificationUnsent">
>;

function zvooveReference(doc: LohnReviewDocument): string | null {
  if (doc.zvooveContactId === null || doc.zvooveContactDbId === null) return null;
  return `Zvoove-Dokument ${doc.zvooveContactId}/${doc.zvooveContactDbId}`;
}

/**
 * The Einreichungsnachweis: the same stored PDF Office sees, read-only. It is not a document Lohn
 * reviews (no Als geprüft / Ablehnen, not part of the review progress): Öffnen and Herunterladen only.
 */
function ReceiptCard({ applicantId, receipt }: { applicantId: string; receipt: SubmissionReceiptView }) {
  const status = describeReceiptStatus(receipt);
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:px-5" data-testid="lohn-submission-receipt">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-brand-charcoal">Einreichungsnachweis</p>
          <p className="text-xs text-brand-muted">
            Systemdokument ·{" "}
            <span className={RECEIPT_TONE_STYLES[status.tone]} data-testid="lohn-submission-receipt-status">
              {status.label}
            </span>
            {receipt.state === "finalized" && receipt.finalizedAt ? ` · Erstellt: ${formatGermanDateTime(receipt.finalizedAt)}` : ""}
          </p>
          {status.detail && <p className="text-xs text-brand-muted">{status.detail}</p>}
        </div>
        {receipt.state === "finalized" && <ReceiptLinks href={`/lohn/applicants/${applicantId}/receipt`} />}
      </div>
    </li>
  );
}

function DocumentCard({ applicantId, document }: { applicantId: string; document: LohnReviewDocument }) {
  const router = useRouter();
  const [override, setOverride] = useState<Override>({});
  const [isDownloading, setIsDownloading] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [isRejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [isRejecting, setIsRejecting] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);

  const doc = { ...document, ...override };
  const exported = doc.exportedAt !== null;
  const canDecide = doc.isCurrent && doc.status === "verified" && exported && doc.lohnDecision === null;
  const rejectedByLohn = doc.lohnDecision === "rejected";
  const unchecked = isUncheckedReviewDocument(doc);

  async function handleDownload() {
    setActionError(null);
    setIsDownloading(true);
    // Opened synchronously inside the click handler (see
    // components/office/document-actions.tsx for why) and only navigated
    // once the signed URL is available.
    const popup = window.open("", "_blank");
    if (popup) {
      popup.opener = null;
    }
    const result = await requestDocumentDownloadAction(applicantId, doc.documentId);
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

  async function handleCheck() {
    setActionError(null);
    setIsChecking(true);
    const result = await checkDocumentAction(applicantId, doc.documentId);
    setIsChecking(false);
    if (!result.success) {
      setActionError(result.error);
      return;
    }
    setOverride((current) => ({ ...current, lohnDecision: "accepted" }));
    router.refresh();
  }

  async function handleReject() {
    setRejectError(null);
    setIsRejecting(true);
    const result = await rejectDocumentAction(applicantId, doc.documentId, rejectReason);
    setIsRejecting(false);
    if (!result.success) {
      setRejectError(result.error);
      return;
    }
    setRejectOpen(false);
    setRejectReason("");
    setNotice(result.notification === "sent" ? NOTIFICATION_SENT_MESSAGE : null);
    // Office's status stays "verified"; only Lohn's decision is new.
    setOverride({
      lohnDecision: "rejected",
      lohnDecisionReason: result.rejectionReason,
      notificationUnsent: result.notification === "failed",
    });
    router.refresh();
  }

  async function handleRetry() {
    setActionError(null);
    setIsRetrying(true);
    const result = await retryRejectionNotificationAction(applicantId, doc.documentId);
    setIsRetrying(false);
    if (!result.success) {
      setActionError(result.error);
      return;
    }
    if (result.notification === "failed") {
      setActionError("Die E-Mail konnte erneut nicht gesendet werden. Bitte versuchen Sie es später noch einmal.");
      return;
    }
    setOverride((current) => ({ ...current, notificationUnsent: false }));
    setNotice(result.notification === "sent" ? NOTIFICATION_SENT_MESSAGE : null);
    router.refresh();
  }

  const reference = zvooveReference(doc);

  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:px-5" data-testid={`lohn-document-${doc.documentId}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-brand-charcoal">{formatDocumentTypeLabel(doc.documentType, doc.side)}</p>
          <p className="break-words text-xs text-brand-muted">
            {doc.originalFilename ?? "–"} · {OFFICE_STATUS_LABELS[doc.status]}
          </p>
          <p className="text-xs text-brand-muted">
            {exported ? `Nach Zvoove exportiert: ${formatGermanDateTime(doc.exportedAt)}` : "Noch nicht nach Zvoove exportiert"}
            {reference ? ` · ${reference}` : ""}
            {exported && !doc.isAcknowledged && doc.isCurrent && (
              <span className="ml-2 rounded-full bg-brand-pink/10 px-2 py-0.5 font-medium text-brand-pink">Neu</span>
            )}
            {unchecked && (
              <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                Noch zu prüfen
              </span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" onClick={handleDownload} disabled={isDownloading}>
            {isDownloading ? "Öffnen…" : "Öffnen"}
          </Button>
          {canDecide && (
            <>
              <Button type="button" onClick={handleCheck} disabled={isChecking}>
                {isChecking ? "Wird gespeichert…" : "Als geprüft markieren"}
              </Button>
              <Button type="button" variant="secondary" onClick={() => setRejectOpen(true)} disabled={isChecking}>
                Ablehnen
              </Button>
            </>
          )}
        </div>
      </div>

      {doc.lohnDecision === "accepted" && (
        <p className="text-sm text-emerald-700">
          Von Lohn geprüft{doc.lohnDecisionByName ? ` (${doc.lohnDecisionByName})` : ""}.
        </p>
      )}

      {rejectedByLohn && (
        <div className="flex flex-col gap-1 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          <p>
            Von Lohn abgelehnt{doc.lohnDecisionByName ? ` (${doc.lohnDecisionByName})` : ""}: {doc.lohnDecisionReason}
          </p>
          {doc.isCurrent && (
            <p className="text-xs">
              Nachreichung wurde angefordert. Die abgelehnte Datei bleibt in Zvoove bestehen und muss dort nach dem
              Export der korrigierten Datei manuell entfernt werden.
            </p>
          )}
        </div>
      )}

      {!rejectedByLohn && doc.status === "rejected" && doc.rejectionReason && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          Von Office abgelehnt: {doc.rejectionReason}
        </p>
      )}

      {rejectedByLohn && doc.isCurrent && doc.notificationUnsent && (
        <div className="flex flex-col items-start gap-1.5">
          <p role="status" className="text-sm text-amber-700">
            {NOTIFICATION_FAILED_MESSAGE}
          </p>
          <Button type="button" variant="secondary" onClick={handleRetry} disabled={isRetrying}>
            {isRetrying ? "Wird gesendet…" : "E-Mail erneut senden"}
          </Button>
        </div>
      )}
      {notice && !doc.notificationUnsent && (
        <p role="status" className="text-sm text-emerald-700">
          {notice}
        </p>
      )}
      {actionError && (
        <p role="alert" className="text-sm text-red-600">
          {actionError}
        </p>
      )}

      <RejectDocumentDialog
        documentId={doc.documentId}
        open={isRejectOpen}
        reason={rejectReason}
        onReasonChange={setRejectReason}
        onCancel={() => setRejectOpen(false)}
        onSubmit={handleReject}
        isSubmitting={isRejecting}
        error={rejectError}
        recipientNotice={BRANCH_NOTICE_MESSAGE}
      />
    </li>
  );
}

/**
 * Documents of the applicant as exported by Office. Current versions can
 * be opened, accepted or rejected by Lohn; replaced versions that reached
 * Zvoove are listed read-only with their Zvoove reference so the old file
 * can be found in PDL.
 */
export function LohnDocumentsSection({ applicantId, documents, progress, receipt = null }: LohnDocumentsSectionProps) {
  const current = documents.filter((doc) => doc.isCurrent);
  const history = documents.filter((doc) => !doc.isCurrent);
  const showReceipt = receipt !== null && receipt.state !== "not_available";

  return (
    <section className="flex flex-col gap-3" aria-labelledby="lohn-documents-heading">
      <h2 id="lohn-documents-heading" className="text-base font-semibold text-brand-charcoal">
        Dokumente
      </h2>
      <p role="status" className="text-sm text-brand-muted" data-testid="lohn-review-progress">
        {progress.total === 0
          ? "Keine Dokumente zur Prüfung."
          : `${progress.accepted + progress.grandfathered + progress.lohnRejectedOpen} von ${progress.total} Dokumenten geprüft${
              progress.unchecked > 0 ? ` · ${progress.unchecked} noch zu prüfen` : ""
            }`}
      </p>
      {current.length === 0 && !showReceipt ? (
        // With no document rows at all, the progress line above ("Keine Dokumente zur
        // Prüfung.") is the empty state; the older sentence only remains when replaced
        // versions are listed below.
        history.length > 0 && (
          <p className="rounded-xl border border-brand-border bg-white p-4 text-sm text-brand-muted">
            Es liegen keine Dokumente vor.
          </p>
        )
      ) : (
        <ul className="flex flex-col divide-y divide-brand-border rounded-xl border border-brand-border bg-white">
          {showReceipt && receipt && <ReceiptCard applicantId={applicantId} receipt={receipt} />}
          {current.map((doc) => (
            <DocumentCard key={doc.documentId} applicantId={applicantId} document={doc} />
          ))}
        </ul>
      )}

      {history.length > 0 && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-brand-charcoal">Ersetzte, bereits exportierte Versionen</h3>
          <ul className="flex flex-col divide-y divide-brand-border rounded-xl border border-brand-border bg-white">
            {history.map((doc) => (
              <li key={doc.documentId} className="flex flex-col gap-0.5 px-4 py-3 text-sm sm:px-5">
                <span className="font-medium text-brand-charcoal">{formatDocumentTypeLabel(doc.documentType, doc.side)}</span>
                <span className="break-words text-xs text-brand-muted">
                  {doc.originalFilename ?? "–"} · exportiert {formatGermanDateTime(doc.exportedAt)}
                  {zvooveReference(doc) ? ` · ${zvooveReference(doc)}` : ""}
                </span>
                {doc.lohnDecision === "rejected" && (
                  <span className="text-xs text-red-700">Von Lohn abgelehnt: {doc.lohnDecisionReason}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
