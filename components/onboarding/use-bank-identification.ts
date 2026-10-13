"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { lookupBankAction } from "@/app/onboarding/[resumeTokenId]/bank-tax/actions";
import { classifyIbanForBankLookup } from "@/lib/bank/iban-bank-code";
import type { BankLookupResponse } from "@/lib/bank/types";

export type BankIdentificationDisplay =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "identified"; bankName: string; bic: string | null }
  | { kind: "not_found" }
  | { kind: "foreign" }
  | { kind: "unavailable" };

type KnownResponse = Exclude<BankLookupResponse, { status: "error" }>;

export type BankLookupSeed = { bankCode: string; response: KnownResponse };

/**
 * What to show under the IBAN field, derived from the IBAN currently in the
 * field. The result is looked up per Bankleitzahl (only those 8 digits are
 * sent, never the account number) and remembered per Bankleitzahl, so editing
 * the account part of an IBAN or retyping a known one asks the server nothing.
 *
 * Nothing is kept as "the last answer": the display is recomputed from the
 * current IBAN on every render, so a result for a previous IBAN can never be
 * shown for a different one.
 */
export function useBankIdentification(
  resumeTokenId: string,
  iban: string,
  seed: BankLookupSeed | null,
): BankIdentificationDisplay {
  const info = useMemo(() => classifyIbanForBankLookup(iban), [iban]);
  const bankCode = info.kind === "german" ? info.bankCode : null;

  const [known, setKnown] = useState<Record<string, KnownResponse>>(
    seed ? { [seed.bankCode]: seed.response } : {},
  );
  const [failedCode, setFailedCode] = useState<string | null>(null);
  const inFlight = useRef<string | null>(null);

  useEffect(() => {
    if (!bankCode || known[bankCode] || failedCode === bankCode || inFlight.current === bankCode) return;
    inFlight.current = bankCode;
    lookupBankAction(resumeTokenId, bankCode)
      .then((response) => {
        if (response.status === "error") {
          setFailedCode(bankCode);
        } else {
          setKnown((previous) => ({ ...previous, [bankCode]: response }));
        }
      })
      .catch(() => setFailedCode(bankCode))
      .finally(() => {
        if (inFlight.current === bankCode) inFlight.current = null;
      });
  }, [bankCode, known, failedCode, resumeTokenId]);

  if (info.kind === "invalid") return { kind: "idle" };
  if (info.kind === "foreign") return { kind: "foreign" };
  if (bankCode === null) return { kind: "not_found" };

  const response = known[bankCode];
  if (response) {
    return response.status === "identified"
      ? { kind: "identified", bankName: response.bankName, bic: response.bic }
      : { kind: "not_found" };
  }
  return failedCode === bankCode ? { kind: "unavailable" } : { kind: "loading" };
}
