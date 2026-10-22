import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadBankDetailsDraft, loadEmploymentDraft } from "@/lib/applicants/profile-service";
import { taxIdQuestionNeedsAttention } from "@/lib/onboarding/bank-details-schema";
import { employmentNeedsRevisitToday } from "@/lib/onboarding/employment-answers";
import { berlinToday } from "@/lib/utils/berlin-date";

// Application-side twin of the database submission gates (public.internal_submit_applicant_onboarding and
// public.internal_employment_answers_complete). The database stays the authority; this check exists so that the
// questionnaire rules hold from the moment the application that asks the questions is live, independent of
// when the gate migration (20261105110000_questionnaire_submit_gates.sql) is activated - see
// docs/questionnaire-rollout.md. It only ever REFUSES a first submission of an in-progress applicant; it never
// writes, and it is never applied to submitted/completed/archived applicants (their replay stays idempotent).
//
// FAIL CLOSED: when the guard cannot read what it needs to judge an applicant whose status it could not rule out
// as "already submitted" (the status read fails or throws, the Supabase client cannot be created, or a draft read
// fails), it answers "unavailable" and the submission is refused with a generic, retryable error before any
// database call that could submit. It never returns "no refusal" on a failed read.

export type ApplicationGateRefusal = "tax_question" | "employment" | "unavailable";

export async function findApplicationGateRefusal(applicantId: string): Promise<ApplicationGateRefusal | null> {
  try {
    const supabase = createAdminClient();

    const { data, error } = await supabase.from("applicants").select("status").eq("id", applicantId).maybeSingle();
    if (error) return "unavailable";

    // No such applicant: there is nothing to guard and the database refuses it (P0002).
    if (!data) return null;

    // Verified submitted / completed / archived: the idempotent replay is left exactly as it was.
    if (data.status !== "in_progress") return null;

    const [bank, employment] = await Promise.all([loadBankDetailsDraft(applicantId), loadEmploymentDraft(applicantId)]);

    // The draft loaders return null when their read fails (or the profile row is missing). For an in-progress
    // applicant neither may pass unchecked.
    if (!bank || !employment) return "unavailable";

    if (taxIdQuestionNeedsAttention(bank)) return "tax_question";
    if (employmentNeedsRevisitToday(employment, berlinToday())) return "employment";
    return null;
  } catch {
    // Deliberately no logging of the error object or the applicant id: it could carry personal data.
    return "unavailable";
  }
}
