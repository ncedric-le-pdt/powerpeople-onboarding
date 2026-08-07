"use server";

import { redirect } from "next/navigation";
import {
  officeLoginFormSchema,
  type OfficeLoginFormValues,
} from "@/lib/validation/office-login-form";
import { signInOfficeUser } from "@/lib/office/auth";

export type OfficeSignInActionResult = { error: string };

// Same generic denial for wrong credentials and for a valid Supabase
// account that just isn't an office user — no signal to distinguish the
// two. A distinct, non-credential-shaped message is used for genuine
// infrastructure failures (lib/office/auth.ts's "error" status) instead
// of collapsing them into this one, which would misreport a service
// outage as a denial.
const GENERIC_DENIAL_MESSAGE = "E-Mail-Adresse oder Passwort ist falsch.";
const SERVICE_ERROR_MESSAGE =
  "Anmeldung derzeit nicht möglich. Bitte versuchen Sie es später erneut.";

export async function officeSignInAction(
  input: OfficeLoginFormValues,
): Promise<OfficeSignInActionResult> {
  const parsed = officeLoginFormSchema.safeParse(input);
  if (!parsed.success) {
    return { error: GENERIC_DENIAL_MESSAGE };
  }

  const result = await signInOfficeUser(parsed.data.email, parsed.data.password);

  if (result.status === "success") {
    redirect("/office");
  }

  if (result.status === "error") {
    return { error: SERVICE_ERROR_MESSAGE };
  }

  return { error: GENERIC_DENIAL_MESSAGE };
}
