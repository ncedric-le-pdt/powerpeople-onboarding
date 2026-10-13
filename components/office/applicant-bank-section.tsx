import type { ReactNode } from "react";
import { DetailSection } from "@/components/office/detail-section";
import { DetailRow } from "@/components/office/detail-row";
import { displayValue } from "@/lib/office/applicant-detail-labels";
import { formatIbanForDisplay } from "@/lib/utils/iban";
import { bankNameLabel, bicLabel } from "@/lib/bank/types";
import { resolveBankView } from "@/lib/bank/resolve";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantBankSectionProps = {
  detail: OfficeApplicantDetail;
  /** Staff Bearbeiten control, rendered next to the heading. */
  headerAction?: ReactNode;
};

// The IBAN is shown in full to authorized Office staff (they must see
// exactly which number is wrong before correcting it), grouped in blocks of
// four for readability. Server-rendered only: never logged, never exported.
//
// BANK-02: bank name and BIC are the identification stored with that IBAN
// (rows saved before BANK-02 are identified live). They are results, not
// fields - there is nothing to edit here; correcting the IBAN through
// Bearbeiten re-identifies the bank.
export function ApplicantBankSection({ detail, headerAction }: ApplicantBankSectionProps) {
  const bank = resolveBankView(detail.iban, detail.bankIdentification);
  return (
    <DetailSection title="Bank" headerAction={headerAction}>
      <DetailRow label="Kontoinhaber" value={displayValue(detail.accountHolder)} />
      <DetailRow label="IBAN" value={displayValue(formatIbanForDisplay(detail.iban))} />
      <DetailRow label="Bankname" value={bankNameLabel(bank)} />
      <DetailRow label="BIC" value={bicLabel(bank)} />
    </DetailSection>
  );
}
