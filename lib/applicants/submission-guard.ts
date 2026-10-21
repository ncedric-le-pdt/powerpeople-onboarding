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

export type ApplicationGateRefusal = "tax_question" | "employment";

export async function findApplicationGateRefusal(applicantId: string): Promise<ApplicationGateRefusal | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase.from("applicants").select("status").eq("id", applicantId).maybeSingle();
  if (error || !data || data.status !== "in_progress") {
    // Unknown or no longer in progress: the database decides (it is idempotent for submitted applicants).
    return null;
  }

  const [bank, employment] = await Promise.all([loadBankDetailsDraft(applicantId), loadEmploymentDraft(applicantId)]);

  if (bank && taxIdQuestionNeedsAttention(bank)) return "tax_question";
  if (employment && employmentNeedsRevisitToday(employment, berlinToday())) return "employment";
  return null;
}
