"use client";

import { useState } from "react";
import { ReceiptLinks } from "@/components/receipt/receipt-links";
import { ReceiptRetryButton } from "@/components/office/receipt-retry-button";
import { ReceiptTransferRecovery } from "@/components/office/receipt-transfer-recovery";
import { canRetryReceipt, describeReceiptStatus, RECEIPT_TONE_STYLES } from "@/components/receipt/receipt-status";
import { describeReceiptTransferStatus, type ReceiptGateVerdict } from "@/lib/office/receipt-transfer-state";
import { useApplicantExportState } from "@/components/office/applicant-export-state";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { SubmissionReceiptView } from "@/lib/receipt/receipt-view";

type ReceiptDocumentRowProps = {
  applicantId: string;
  receipt: SubmissionReceiptView;
  /** The Zvoove recovery of an uncertain transfer can be run for this applicant. */
  reconciliationAvailable?: boolean;
  /** Number of table columns, for the full-width explanation row. */
  columnCount?: number;
  /** Server-computed verdict on whether the PE transfer is possible for this applicant's zvoove target. */
  receiptGate?: ReceiptGateVerdict;
  /** The applicant itself is already exported to zvoove. */
  applicantExported?: boolean;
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
  columnCount = 5,
  receiptGate = "not_activated",
  applicantExported = false,
}: ReceiptDocumentRowProps) {
  const { receiptTransferred, applicantExported: applicantJustExported } = useApplicantExportState();
  // The state a just-finished retry committed wins over the server-rendered one (same reasoning as
  // the document rows: do not depend on router.refresh() to show the result of an action).
  const [retried, setRetried] = useState<SubmissionReceiptView["state"] | null>(null);
  const effective: SubmissionReceiptView =
    retried !== null && retried !== receipt.state ? { ...receipt, state: retried, failureCode: null, leaseExpired: false } : receipt;
  const status = describeReceiptStatus(effective);
  // What the last transfer action returned wins over the server-rendered state, like the document rows.
  const exportState = receiptTransferred ? "exported" : receipt.exportState;
  const transfer = describeReceiptTransferStatus({
    receiptFinalized: effective.state === "finalized",
    exportState,
    gate: receiptGate,
    applicantExported: applicantExported || applicantJustExported,
  });
  const uncertainTransfer = effective.state === "finalized" && exportState === "reconciliation_required" && effective.receiptId;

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
          {transfer && (
            <span className="block text-xs" data-testid="submission-receipt-transfer" data-transfer-kind={transfer.kind}>
              <span className={RECEIPT_TONE_STYLES[transfer.tone]}>zvoove: {transfer.label}</span>
              {transfer.detail && <span className="block">{transfer.detail}</span>}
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
            />
          </td>
        </tr>
      )}
    </>
  );
}
