import type { SupabaseClient } from "@supabase/supabase-js";
import type { Branch } from "@/lib/data/branches";

export type LohnAuthorizationResult =
  | { status: "authorized"; userId: string; fullName: string; branch: Branch }
  | { status: "unauthorized" };

/**
 * The single place that queries `lohn_users` and interprets the result —
 * the Lohn login flow (auth.ts) and the protected DAL (session.ts) both
 * call this and only this. Deliberately separate from
 * lib/office/authorization.ts: an office_users row never authorizes
 * anything under /lohn, and a lohn_users row never authorizes anything
 * under /office.
 *
 * `.maybeSingle()` treats "no rows" as a non-error null, so an `error`
 * is always a genuine query failure and throws instead of collapsing
 * into "unauthorized".
 *
 * No "server-only" import: this only operates on the client it is given,
 * which keeps it importable from integration tests.
 */
export async function checkLohnAuthorization(
  supabase: SupabaseClient,
  userId: string,
): Promise<LohnAuthorizationResult> {
  const { data, error } = await supabase
    .from("lohn_users")
    .select("id, full_name, branch")
    .eq("id", userId)
    .maybeSingle();

  if (error) {
    console.error("lohn_users lookup failed, code:", error.code);
    throw new Error("lohn_users lookup failed", { cause: error });
  }

  if (!data) {
    return { status: "unauthorized" };
  }

  return {
    status: "authorized",
    userId: data.id,
    fullName: data.full_name,
    branch: data.branch as Branch,
  };
}
