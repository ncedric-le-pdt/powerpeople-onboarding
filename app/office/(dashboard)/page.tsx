import type { Metadata } from "next";
import { Card } from "@/components/ui/card";

export const metadata: Metadata = {
  title: "Office Dashboard | PowerPeople",
};

// Empty placeholder — Ticket 5.13.1 builds only the dashboard shell.
// Applicant management, document review, and exports are separate,
// later tickets.
export default function OfficeDashboardPage() {
  return (
    <Card className="flex min-h-[240px] flex-col items-center justify-center gap-2 text-center">
      <h1 className="text-lg font-semibold text-brand-charcoal">
        Willkommen im Office-Bereich
      </h1>
      <p className="max-w-sm text-sm text-brand-muted">
        Hier entsteht das Office-Dashboard. Es sind noch keine Inhalte
        verfügbar.
      </p>
    </Card>
  );
}
