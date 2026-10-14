import Link from "next/link";
import { Card } from "@/components/ui/card";

// Real 404 (via notFound()) for every "no such Belehrungen employee"
// case — see page.tsx.
export default function OfficeBelehrungEmployeeNotFound() {
  return (
    <Card className="flex min-h-[240px] flex-col items-center justify-center gap-3 text-center">
      <h1 className="text-lg font-semibold text-brand-charcoal">Mitarbeiter nicht gefunden</h1>
      <p className="max-w-sm text-sm text-brand-muted">
        Dieser Mitarbeiter existiert nicht, wurde noch nicht exportiert oder die Adresse ist fehlerhaft.
      </p>
      <Link
        href="/office/belehrungen"
        className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
      >
        Zurück zu Belehrungen
      </Link>
    </Card>
  );
}
