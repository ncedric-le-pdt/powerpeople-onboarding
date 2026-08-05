"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import {
  createAdditionalInfoSchema,
  toAdditionalInfoPayload,
  type AdditionalInfoFormValues,
} from "@/lib/onboarding/additional-info-schema";
import { verifyApplicantSession } from "@/lib/applicants/session-verification";
import { saveAdditionalInfo, loadAdditionalInfoDraft } from "@/lib/applicants/profile-service";

const RESUME_TOKEN_COOKIE_NAME = "pp_onboarding_v1";
const resumeTokenIdSchema = z.uuid();

// Shape-only check (Ticket 5.11.6B): the *real* validation
// (createAdditionalInfoSchema) can't run yet at this point — it needs
// the server-derived EU status, which isn't known until after the
// session is verified and the applicant's profile is loaded (see
// below). This only guards against a structurally malformed payload
// before spending a database round trip on it; it enforces no business
// rule and accepts every string a real form submission could produce
// either way (EU or non-EU).
const baseInputShapeSchema = z.object({
  insuranceType: z.string(),
  insuranceStatus: z.string(),
  providerName: z.string(),
  hasResidencePermit: z.string(),
  hasWorkPermit: z.string(),
  permitValidUntil: z.string(),
});

const GENERIC_ERROR_MESSAGE =
  "Bei der Verarbeitung Ihrer Anfrage ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.";

export type SaveAdditionalInfoActionResult =
  | { success: true }
  | { success: false; error: string };

export async function saveAdditionalInfoAction(
  resumeTokenId: string,
  input: AdditionalInfoFormValues,
): Promise<SaveAdditionalInfoActionResult> {
  // 1. resumeTokenId shape.
  const parsedResumeTokenId = resumeTokenIdSchema.safeParse(resumeTokenId);
  if (!parsedResumeTokenId.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // 2. Base input shape (see baseInputShapeSchema's own comment for why
  // this can't be the real, EU-aware schema yet).
  const parsedBaseInput = baseInputShapeSchema.safeParse(input);
  if (!parsedBaseInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // 3. Read the HttpOnly session cookie. Never trust an applicantId
  // supplied by the browser (and none is accepted here — there's no
  // such parameter). Identity is re-derived from resumeTokenId + this
  // cookie + a fresh session verification, exactly like every page load
  // does. This runs on every save, independent of whatever the page
  // already checked.
  const cookieStore = await cookies();
  const rawToken = cookieStore.get(RESUME_TOKEN_COOKIE_NAME)?.value;

  if (!rawToken) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // 4. Verify the session.
  const session = await verifyApplicantSession(
    parsedResumeTokenId.data,
    rawToken,
  );

  if (!session.valid) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // 5. Load derived EU status server-side — the browser never supplies
  // this, has no way to override it, and cannot see this read happen.
  const draft = await loadAdditionalInfoDraft(session.applicantId);

  if (!draft || draft.isEuCitizen === null) {
    // Reject generically rather than trusting client input, exactly
    // like every other failure path here — this also covers the case
    // where a client bypassed the UI entirely and posted a payload
    // while EU status is still undetermined.
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // 6. Create/use the correct conditional schema, now that isEuCitizen
  // is known and trustworthy.
  const schema = createAdditionalInfoSchema(draft.isEuCitizen);
  const parsedInput = schema.safeParse(input);
  if (!parsedInput.success) {
    return { success: false, error: GENERIC_ERROR_MESSAGE };
  }

  // 7. Convert payload.
  const payload = toAdditionalInfoPayload(parsedInput.data, draft.isEuCitizen);

  // 8. Call the service/RPC.
  const result = await saveAdditionalInfo(session.applicantId, payload);

  if (!result.success) {
    return { success: false, error: result.error };
  }

  return { success: true };
}
