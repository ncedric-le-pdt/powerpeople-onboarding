import type { SupabaseClient } from "@supabase/supabase-js";
import type { Branch } from "@/lib/data/branches";
import type { OfficeRole } from "@/lib/office/branch-context";

export type OfficeAuthorizationResult =
  /** `branch` is the account's assigned branch: always set for "office", always null for "admin". */
  | { status: "authorized"; userId: string; fullName: string; role: OfficeRole; branch: Branch | null }
  | { status: "unauthorized" };

/**
 * The single place that queries `office_users` and interprets the
 * result — both the login flow (lib/office/auth.ts) and the protected
 * DAL (lib/office/session.ts) call this and only this for "is this
 * Supabase user an office user", so the authorization semantics are
 * defined exactly once.
 *
 * `.maybeSingle()` already treats "no rows" as a non-error null result
 * (same convention as lib/applicants/session-verification.ts), so an
 * `error` here always means a genuine query failure — never "not
 * authorized". Throws in that case rather than returning a status for
 * it, so callers can't accidentally collapse an infrastructure failure
 * into an ordinary denial.
 *
 * Deliberately no `"server-only"` import: unlike auth.ts/session.ts,
 * this module never touches cookies()/next/headers — it only operates
 * on the client it's given — so it stays importable from
 * tests/integration/database/office-users.test.ts, exactly like
 * lib/applicants/tokens.ts stays importable from
 * tests/helpers/applicant-fixtures.ts for the same reason.
 */
export async function checkOfficeAuthorization(
  supabase: SupabaseClient,
  userId: string,
): Promise<OfficeAuthorizationResult> {
  const { data, error } = await supabase
    .from("office_users")
    .select("id, full_name, branch, role")
    .eq("id", userId)
    .maybeSingle();

  if (error) {
    console.error("office_users lookup failed, code:", error.code);
    throw new Error("office_users lookup failed", { cause: error });
  }

  // A deactivated account is hidden by the table's own-row policy, so it
  // arrives here as "no row". An unknown role, or an Office account without a
  // branch, is denied as well.
  const role = data?.role;
  if (!data || (role !== "office" && role !== "admin") || (role === "office" && !data.branch)) {
    return { status: "unauthorized" };
  }

  return {
    status: "authorized",
    userId: data.id,
    fullName: data.full_name,
    role,
    // A trusted database value (public.branch_enum), not browser input. An
    // Administrator never has an assigned branch; see branch-context.ts.
    branch: role === "admin" ? null : (data.branch as Branch),
  };
}
