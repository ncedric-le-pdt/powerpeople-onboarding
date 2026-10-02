"use server";

import { redirect } from "next/navigation";
import { signOutLohnUser } from "@/lib/lohn/auth";

export type LohnSignOutActionResult = { error: string } | undefined;

const SIGN_OUT_ERROR_MESSAGE = "Abmeldung fehlgeschlagen. Bitte versuchen Sie es erneut.";

/** Only redirects on a confirmed sign-out; a failure is reported instead of pretending the session is gone. */
export async function lohnSignOutAction(): Promise<LohnSignOutActionResult> {
  const result = await signOutLohnUser();

  if (result.status === "error") {
    return { error: SIGN_OUT_ERROR_MESSAGE };
  }

  redirect("/lohn/login");
}
