"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { DocumentExportStateEntry } from "@/lib/zvoove/outbound/errors";
import type { OfficeApplicantDocumentStatus } from "@/lib/office/applicant-detail-service";

/**
 * Client-side facts that several separate parts of the applicant detail
 * page need to agree on, learned from Server Action results rather than
 * from a router refresh:
 *
 *  - which documents Office just verified/rejected (the document rows own
 *    that state, the transfer control needs it),
 *  - which per-document Zvoove outcomes an export just produced,
 *  - whether the applicant was just exported (the applicant export button
 *    lives in the Prüfstatus card, the documents transfer control in the
 *    Dokumente card),
 *  - whether the Einreichungsnachweis was just transferred (the transfer
 *    control reports it, the receipt row shows it).
 *
 * All of it is an overlay on server-rendered data and is only ever set
 * from a successful action's returned result — never optimistically.
 * Without a provider (component tests, other pages) the overlay is empty
 * and every setter is a no-op.
 */
type ApplicantExportStateValue = {
  reviewedStatus: Record<string, OfficeApplicantDocumentStatus>;
  exportStates: Record<string, DocumentExportStateEntry["state"]>;
  applicantExported: boolean;
  receiptTransferred: boolean;
  reportReviewed: (documentId: string, status: OfficeApplicantDocumentStatus) => void;
  reportExportStates: (entries: DocumentExportStateEntry[]) => void;
  reportApplicantExported: () => void;
  reportReceiptTransferred: () => void;
};

const NOOP_VALUE: ApplicantExportStateValue = {
  reviewedStatus: {},
  exportStates: {},
  applicantExported: false,
  receiptTransferred: false,
  reportReviewed: () => {},
  reportExportStates: () => {},
  reportApplicantExported: () => {},
  reportReceiptTransferred: () => {},
};

const ApplicantExportStateContext = createContext<ApplicantExportStateValue>(NOOP_VALUE);

export function ApplicantExportStateProvider({ children }: { children: ReactNode }) {
  const [reviewedStatus, setReviewedStatus] = useState<ApplicantExportStateValue["reviewedStatus"]>({});
  const [exportStates, setExportStates] = useState<ApplicantExportStateValue["exportStates"]>({});
  const [applicantExported, setApplicantExported] = useState(false);
  const [receiptTransferred, setReceiptTransferred] = useState(false);

  const reportReviewed = useCallback((documentId: string, status: OfficeApplicantDocumentStatus) => {
    setReviewedStatus((prev) => ({ ...prev, [documentId]: status }));
  }, []);
  const reportExportStates = useCallback((entries: DocumentExportStateEntry[]) => {
    setExportStates((prev) => {
      const next = { ...prev };
      for (const entry of entries) {
        next[entry.documentId] = entry.state;
      }
      return next;
    });
  }, []);
  const reportApplicantExported = useCallback(() => setApplicantExported(true), []);
  const reportReceiptTransferred = useCallback(() => setReceiptTransferred(true), []);

  const value = useMemo(
    () => ({
      reviewedStatus,
      exportStates,
      applicantExported,
      receiptTransferred,
      reportReviewed,
      reportExportStates,
      reportApplicantExported,
      reportReceiptTransferred,
    }),
    [reviewedStatus, exportStates, applicantExported, receiptTransferred, reportReviewed, reportExportStates, reportApplicantExported, reportReceiptTransferred],
  );

  return <ApplicantExportStateContext.Provider value={value}>{children}</ApplicantExportStateContext.Provider>;
}

export function useApplicantExportState(): ApplicantExportStateValue {
  return useContext(ApplicantExportStateContext);
}
