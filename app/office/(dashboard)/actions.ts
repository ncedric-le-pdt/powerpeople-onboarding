"use server";

import { redirect } from "next/navigation";
import { signOutOfficeUser } from "@/lib/office/auth";

export type OfficeSignOutActionResult = { error: string } | undefined;

const SIGN_OUT_ERROR_MESSAGE = "Abmeldung fehlgeschlagen. Bitte versuchen Sie es erneut.";

/**
 * Only redirects on a confirmed sign-out. On failure, returns an error
 * instead of redirecting as though the user were logged out — the
 * server-side session may still be live (see lib/office/auth.ts's
 * signOutOfficeUser for why that distinction matters).
 */
export async function officeSignOutAction(): Promise<OfficeSignOutActionResult> {
  const result = await signOutOfficeUser();

  if (result.status === "error") {
    return { error: SIGN_OUT_ERROR_MESSAGE };
  }

  redirect("/office/login");
}
