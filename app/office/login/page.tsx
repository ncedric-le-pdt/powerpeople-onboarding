import type { Metadata } from "next";
import Image from "next/image";
import { redirect } from "next/navigation";
import { Card } from "@/components/ui/card";
import { OfficeLoginForm } from "@/components/office/office-login-form";
import { verifyOfficeSession } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Office Anmeldung | PowerPeople",
};

// Guest-only: an already-authorized visitor is bounced straight to the
// dashboard, using the same authoritative verifyOfficeSession() DAL every
// other authorization decision in this feature goes through — not a
// separate/duplicated check, and not something proxy.ts's optimistic
// layer takes on.
export default async function OfficeLoginPage() {
  const session = await verifyOfficeSession();
  // An Administrator without a branch is signed in too: /office sends them on to the chooser.
  if (session.valid || session.reason === "branch_required") {
    redirect("/office");
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-brand-bg-secondary px-4 py-10 sm:gap-8 sm:px-6 sm:py-16 lg:px-8">
      <Image
        src="/powerpeople-logo.png"
        width={785}
        height={257}
        alt="PowerPeople"
        className="h-auto w-[240px] sm:w-[276px]"
      />

      <Card className="w-full max-w-md">
        <h1 className="mb-6 text-xl font-bold text-brand-charcoal sm:text-2xl">
          Office Anmeldung
        </h1>
        <OfficeLoginForm />
      </Card>
    </main>
  );
}
