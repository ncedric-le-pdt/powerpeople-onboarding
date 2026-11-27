import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Card } from "@/components/ui/card";
import { AdminBranchChooser } from "@/components/office/admin-branch-chooser";
import { verifyOfficeIdentity, verifyOfficeSession } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Standort wählen | PowerPeople Office",
};

// Outside the (dashboard) layout on purpose: that layout requires a branch,
// and this is where an Administrator chooses the first one. No applicant data
// is read here.
export default async function OfficeSelectBranchPage() {
  const identity = await verifyOfficeIdentity();
  if (!identity.valid) {
    redirect("/office/login");
  }
  const session = await verifyOfficeSession();
  if (session.valid) {
    redirect("/office");
  }
  if (identity.role !== "admin") {
    redirect("/office/login");
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-brand-bg-secondary px-4 py-10">
      <Card className="w-full max-w-md">
        <h1 className="mb-2 text-xl font-bold text-brand-charcoal sm:text-2xl">Standort wählen</h1>
        <p className="mb-6 text-sm text-brand-muted">
          Angemeldet als {identity.fullName}. Es werden nur die Daten des gewählten Standorts angezeigt.
        </p>
        <AdminBranchChooser />
      </Card>
    </main>
  );
}
