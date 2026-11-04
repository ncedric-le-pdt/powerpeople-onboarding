import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

export type ApplicantIdentityNames = { firstName: string | null; lastName: string | null };

/**
 * The applicant's own first and last name, read only when the name-assisted
 * identity check is actually needed (the live zvoove record carries no
 * Personalnummer). Nothing else from the profile is read, so an incomplete
 * profile can never block a document-only export whose Personalnummer matches.
 * A read failure is "no name signal", never an exception.
 */
export async function loadApplicantIdentityNames(applicantId: string): Promise<ApplicantIdentityNames | null> {
  const { data, error } = await createAdminClient()
    .from("applicant_profiles")
    .select("first_name, last_name")
    .eq("applicant_id", applicantId)
    .maybeSingle();
  if (error || !data) {
    return null;
  }
  return { firstName: data.first_name, lastName: data.last_name };
}
