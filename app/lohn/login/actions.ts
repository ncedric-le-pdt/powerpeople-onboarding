"use server";

import { redirect } from "next/navigation";
import { officeLoginFormSchema, type OfficeLoginFormValues } from "@/lib/validation/office-login-form";
import { signInLohnUser } from "@/lib/lohn/auth";

export type LohnSignInActionResult = { error: string };

// One generic denial for wrong credentials and for a valid account that is
// not a Lohn user (including every Office user) — no signal to tell them
// apart. Infrastructure failures get their own, non-credential message.
const GENERIC_DENIAL_MESSAGE = "E-Mail-Adresse oder Passwort ist falsch.";
const SERVICE_ERROR_MESSAGE = "Anmeldung derzeit nicht möglich. Bitte versuchen Sie es später erneut.";

export async function lohnSignInAction(input: OfficeLoginFormValues): Promise<LohnSignInActionResult> {
  const parsed = officeLoginFormSchema.safeParse(input);
  if (!parsed.success) {
    return { error: GENERIC_DENIAL_MESSAGE };
  }

  const result = await signInLohnUser(parsed.data.email, parsed.data.password);

  if (result.status === "success") {
    redirect("/lohn");
  }

  if (result.status === "error") {
    return { error: SERVICE_ERROR_MESSAGE };
  }

  return { error: GENERIC_DENIAL_MESSAGE };
}
