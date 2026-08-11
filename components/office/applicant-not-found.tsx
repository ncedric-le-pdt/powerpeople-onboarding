import Link from "next/link";
import { Card } from "@/components/ui/card";

// Dedicated UI for both not-found cases the detail route can hit: an
// invalid (non-UUID) applicantId, and a syntactically valid UUID that
// doesn't match any applicant. Both are ordinary, expected outcomes —
// rendered via Next's real notFound()/not-found.tsx mechanism (a real
// 404 response), not routed through the Office error boundary, which
// is reserved for genuine infrastructure failures.
export function ApplicantNotFound() {
  return (
    <Card className="flex min-h-[240px] flex-col items-center justify-center gap-3 text-center">
      <h1 className="text-lg font-semibold text-brand-charcoal">Bewerber:in nicht gefunden</h1>
      <p className="max-w-sm text-sm text-brand-muted">
        Diese:r Bewerber:in existiert nicht oder die Adresse ist fehlerhaft.
      </p>
      <Link
        href="/office/applicants"
        className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
      >
        Zurück zu Bewerber:innen
      </Link>
    </Card>
  );
}
