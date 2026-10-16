"use client";

import { useState } from "react";
import { ReceiptLinks } from "@/components/receipt/receipt-links";
import { ReceiptRetryButton } from "@/components/office/receipt-retry-button";
import { ReceiptTransferRecovery } from "@/components/office/receipt-transfer-recovery";
import { canRetryReceipt, describeReceiptStatus, RECEIPT_TONE_STYLES } from "@/components/receipt/receipt-status";
import { describeExportStatusOverride } from "@/lib/office/document-export-state";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";

type ReceiptDocumentRowProps = {
  applicantId: string;
  receipt: SubmissionReceiptView;
  /** The Zvoove recovery of an uncertain transfer can be run for this applicant. */
  reconciliationAvailable?: boolean;
  /** When the uncertain transfer was recorded, and the server time it was read at (wait indication only). */
  uncertainSince?: string | null;
  serverNow?: string | null;
  /** Number of table columns, for the full-width explanation row. */
  columnCount?: number;
};

/**
 * The Einreichungsnachweis as the first row of the existing Dokumente table. It is a system-
 * generated document, not an upload: it is never "Erforderlich", never reviewable and not part of
 * the missing-documents summary. Öffnen/Herunterladen go through the authenticated receipt route
 * (SHA-256 verified); the retry island appears only while generation is pending, failed or
 * interrupted.
 */
export function ReceiptDocumentRow({
  applicantId,
  receipt,
  reconciliationAvailable = false,
  uncertainSince = null,
  serverNow = null,
  columnCount = 5,
}: ReceiptDocumentRowProps) {
  // The state a just-finished retry committed wins over the server-rendered one (same reasoning as
  // the document rows: do not depend on router.refresh() to show the result of an action).
  const [retried, setRetried] = useState<SubmissionReceiptView["state"] | null>(null);
  const effective: SubmissionReceiptView =
    retried !== null && retried !== receipt.state ? { ...receipt, state: retried, failureCode: null, leaseExpired: false } : receipt;
  const status = describeReceiptStatus(effective);
  const transfer = describeExportStatusOverride({ reviewStatus: "verified", exportState: receipt.exportState });
  const uncertainTransfer = effective.state === "finalized" && effective.exportState === "reconciliation_required" && effective.receiptId;

  return (
    <>
      <tr data-testid="submission-receipt-row">
        <td className="py-2 pr-4 font-medium text-brand-charcoal">
          Einreichungsnachweis
          <span className="block text-xs font-normal text-brand-muted">Systemdokument</span>
        </td>
        <td className="py-2 pr-4 text-brand-muted">–</td>
        <td className="py-2 pr-4 text-brand-muted">
          <span className={RECEIPT_TONE_STYLES[status.tone]} data-testid="submission-receipt-status">
            {status.label}
          </span>
          {status.detail && <span className="block text-xs">{status.detail}</span>}
          {effective.state === "finalized" && transfer && (
            <span className="block text-xs" data-testid="submission-receipt-transfer">
              zvoove: {transfer.label}
            </span>
          )}
        </td>
        <td className="py-2 pr-4 text-brand-muted">{formatGermanDateTime(effective.finalizedAt)}</td>
        <td className="py-2 pr-4">
          {effective.state === "finalized" ? (
            <ReceiptLinks href={`/office/applicants/${applicantId}/receipt`} />
          ) : canRetryReceipt(effective) ? (
            <div className="flex justify-end">
              <ReceiptRetryButton
                applicantId={applicantId}
                label={effective.state === "pending" ? "Jetzt erstellen" : "Erneut versuchen"}
                onResult={setRetried}
              />
            </div>
          ) : null}
        </td>
      </tr>
      {uncertainTransfer && effective.receiptId && (
        <tr data-testid="submission-receipt-recovery">
          <td colSpan={columnCount} className="pb-2 pl-0 pr-4">
            <ReceiptTransferRecovery
              applicantId={applicantId}
              receiptId={effective.receiptId}
              reconciliationAvailable={reconciliationAvailable}
              uncertainSince={uncertainSince}
              serverNow={serverNow}
            />
          </td>
        </tr>
      )}
    </>
  );
}
