"use server";

import {
  submitInformationRequestAnswer,
  type InformationRequestSubmitResult,
} from "@/lib/information-requests/public-service";

/**
 * The only write an unauthenticated visitor can make: one answer for the
 * request their link belongs to. The link token is the sole credential; the
 * service validates it, the length and the one-answer rule.
 */
export async function submitInformationRequestAnswerAction(
  token: string,
  answer: string,
): Promise<InformationRequestSubmitResult> {
  try {
    return await submitInformationRequestAnswer(String(token), answer);
  } catch {
    console.error("Failed to submit information request answer", { code: "UNEXPECTED_ERROR" });
    return { outcome: "error" };
  }
}
