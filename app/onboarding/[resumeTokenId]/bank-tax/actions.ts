"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import {
  bankDetailsSchema,
  toBankDetailsPayload,
  type BankDetailsFormValues,
} from "@/lib/onboarding/bank-details-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import { saveBankDetails } from "@/lib/applicants/profile-service";
import { identifyBankFromIban, lookupBankCode } from "@/lib/bank/directory";
import type { BankLookupResponse } from "@/lib/bank/types";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SaveBankDetailsActionResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Identity is never taken from the browser: it is re-derived from
 * resumeTokenId + the HttpOnly cookie + a fresh session verification, exactly
 * like every page load does. Used by every action in this file.
 */
async function verifiedApplicantId(resumeTokenId: string): Promise<string | null> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) return null;

  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;
  if (!rawToken) return null;

  const session = await verifyApplicantSession(parsedResumeTokenId.data, rawToken);
  return session.valid ? session.applicantId : null;
}

/**
 * BANK-02: shows the applicant which bank an IBAN belongs to before they save.
 * Receives ONLY the 8-digit Bankleitzahl (characters 5-12 of a German IBAN) -
 * never the account number or the full IBAN - and answers from the vendored
 * Bundesbank directory: no third party is involved and nothing is logged. It
 * is display guidance only: saving re-derives the identification from the IBAN
 * on the server and ignores whatever the browser showed.
 */
export async function lookupBankAction(
  resumeTokenId: string,
  bankCode: string,
): Promise<BankLookupResponse> {
  if (typeof bankCode !== "string" || !/^[0-9]{8}$/.test(bankCode)) {
    return { status: "error" };
  }
  if (!(await verifiedApplicantId(resumeTokenId))) {
    return { status: "error" };
  }

  const entry = lookupBankCode(bankCode);
  return entry ? { status: "identified", bankName: entry.bankName, bic: entry.bic } : { status: "not_found" };
}

export async function saveBankDetailsAction(
  resumeTokenId: string,
  input: BankDetailsFormValues,
): Promise<SaveBankDetailsActionResult> {
  const parsedInput = bankDetailsSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // Never trust an applicantId supplied by the browser (and none is
  // accepted here - there's no such parameter). This runs on every save,
  // independent of whatever the page already checked.
  const applicantId = await verifiedApplicantId(resumeTokenId);
  if (!applicantId) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const payload = toBankDetailsPayload(parsedInput.data);

  // BANK-02: the bank identification is derived HERE, from the validated IBAN,
  // and written together with it. Nothing the browser displayed or sent is
  // trusted; an unknown bank or a foreign IBAN never blocks the save.
  const result = await saveBankDetails(applicantId, payload, identifyBankFromIban(payload.iban));

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true };
}
