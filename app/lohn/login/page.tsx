import type { Metadata } from "next";
import Image from "next/image";
import { redirect } from "next/navigation";
import { Card } from "@/components/ui/card";
import { LohnLoginForm } from "@/components/lohn/lohn-login-form";
import { verifyLohnSession } from "@/lib/lohn/session";

export const metadata: Metadata = {
  title: "Lohn Anmeldung | PowerPeople",
};

// Guest-only: an already-authorized Lohn user goes straight to the
// dashboard (same authoritative DAL as every other Lohn decision).
export default async function LohnLoginPage() {
  const session = await verifyLohnSession();
  if (session.valid) {
    redirect("/lohn");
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
        <h1 className="mb-6 text-xl font-bold text-brand-charcoal sm:text-2xl">Lohn Anmeldung</h1>
        <LohnLoginForm />
      </Card>
    </main>
  );
}
