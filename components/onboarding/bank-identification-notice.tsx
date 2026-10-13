import { BANK_NOT_FOUND_LABEL, BANK_NO_BIC_LABEL } from "@/lib/bank/types";
import type { BankIdentificationDisplay } from "@/components/onboarding/use-bank-identification";

/**
 * Read-only result of the automatic bank identification, shown under the IBAN
 * field before the applicant saves. Bank name and BIC are results, never
 * inputs: there is nothing to type or correct here, and an unknown bank or a
 * foreign IBAN never stops the applicant from continuing.
 */
export function BankIdentificationNotice({ display }: { display: BankIdentificationDisplay }) {
  return (
    <div aria-live="polite" data-testid="bank-identification">
      {display.kind === "loading" && <p className="text-sm text-brand-muted">Bank wird ermittelt …</p>}

      {display.kind === "identified" && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg border border-brand-border bg-brand-bg-secondary px-4 py-3 text-sm">
          <dt className="text-brand-muted">Bank</dt>
          <dd className="font-medium text-brand-charcoal">{display.bankName}</dd>
          <dt className="text-brand-muted">BIC</dt>
          <dd className="font-medium text-brand-charcoal">{display.bic ?? BANK_NO_BIC_LABEL}</dd>
        </dl>
      )}

      {display.kind === "not_found" && (
        <p className="text-sm text-brand-muted">
          {BANK_NOT_FOUND_LABEL}. Sie können trotzdem fortfahren.
        </p>
      )}

      {display.kind === "foreign" && (
        <p className="text-sm text-brand-muted">
          Für diese IBAN wird die Bank nicht automatisch ermittelt. Sie können trotzdem fortfahren.
        </p>
      )}

      {display.kind === "unavailable" && (
        <p className="text-sm text-brand-muted">
          Die Bank konnte gerade nicht ermittelt werden. Sie können trotzdem fortfahren.
        </p>
      )}
    </div>
  );
}
