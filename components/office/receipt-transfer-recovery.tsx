"use client";

import { useState } from "react";
import {
  DocumentReconciliationAction,
  RECONCILIATION_NOTICE_STYLES,
  type ReconciliationNotice,
} from "@/components/office/document-reconciliation-action";

type ReceiptTransferRecoveryProps = {
  applicantId: string;
  receiptId: string;
  /** The backend can run the Zvoove check for this applicant (exported, target type known). */
  reconciliationAvailable: boolean;
  uncertainSince?: string | null;
  serverNow?: string | null;
};

/**
 * Explains an uncertain Zvoove transfer of the Einreichungsnachweis and, where the backend can
 * enforce its checks, offers the same two recoveries as for documents (reading Zvoove, or an
 * explicit, recorded attestation). Nothing here sends anything to Zvoove.
 */
export function ReceiptTransferRecovery({ applicantId, receiptId, reconciliationAvailable, uncertainSince = null, serverNow = null }: ReceiptTransferRecoveryProps) {
  const [notice, setNotice] = useState<ReconciliationNotice | null>(null);
  return (
    <div className="text-sm">
      <p className="text-brand-muted">
        Die Übertragung des Einreichungsnachweises an zvoove ist unklar: zvoove hat nicht eindeutig geantwortet, die Datei kann dort
        trotzdem angekommen sein. Er wird nicht automatisch erneut gesendet, damit keine doppelten Dateien entstehen.
      </p>
      {reconciliationAvailable && (
        <div className="mt-2">
          <DocumentReconciliationAction
            applicantId={applicantId}
            documentId={receiptId}
            target="receipt"
            uncertainSince={uncertainSince}
            serverNow={serverNow}
            onNotice={setNotice}
          />
        </div>
      )}
      {notice && (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={`mt-2 text-sm ${RECONCILIATION_NOTICE_STYLES[notice.tone]}`}
        >
          {notice.message}
        </p>
      )}
    </div>
  );
}
