import Link from "next/link";
import { Card } from "@/components/ui/card";

export default function LohnArchivedApplicantNotFound() {
  return (
    <Card className="mx-auto flex max-w-md flex-col items-center gap-3 text-center">
      <h1 className="text-lg font-semibold text-brand-charcoal">Bewerber:in nicht gefunden</h1>
      <p className="text-sm text-brand-muted">Diese Person existiert nicht oder ist nicht im Archiv Ihres Standorts.</p>
      <Link href="/lohn/archive" className="text-sm font-semibold text-brand-pink hover:underline">
        Zum Archiv
      </Link>
    </Card>
  );
}
