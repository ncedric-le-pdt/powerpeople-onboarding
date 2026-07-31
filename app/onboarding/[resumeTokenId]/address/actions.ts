"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import {
  addressSchema,
  toAddressPayload,
  type AddressFormValues,
} from "@/lib/onboarding/address-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import { saveAddress } from "@/lib/applicants/profile-service";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SaveAddressActionResult =
  | { success: true }
  | { success: false; error: string };

export async function saveAddressAction(
  resumeTokenId: string,
  input: AddressFormValues,
): Promise<SaveAddressActionResult> {
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const parsedInput = addressSchema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // Never trust an applicantId supplied by the browser (and none is
  // accepted here — there's no such parameter). Identity is re-derived
  // from resumeTokenId + the HttpOnly cookie + a fresh session
  // verification, exactly like every page load does. This runs on every
  // save, independent of whatever the page already checked.
  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const session = await verifyApplicantSession(
    parsedResumeTokenId.data,
    rawToken,
  );

  if (!session.valid) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  const result = await saveAddress(
    session.applicantId,
    toAddressPayload(parsedInput.data),
  );

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true };
}
