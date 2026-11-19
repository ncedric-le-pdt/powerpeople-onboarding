import type { ReactNode } from "react";
import { ReceiptLinks } from "@/components/receipt/receipt-links";
import { formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { CompletionDocumentView } from "@/lib/belehrungen/completion/service";

type CompletionDocumentCardProps = {
  view: CompletionDocumentView;
  /** Authenticated route serving the verified PDF. */
  href: string;
  /** Office only: the retry control, shown for pending / failed / interrupted generation. */
  retry?: ReactNode;
};

/** Belehrungsnachweis (completion PDF): status plus Öffnen / Herunterladen. Shared by Office and Lohn. */
export function CompletionDocumentCard({ view, href, retry }: CompletionDocumentCardProps) {
  if (view.state === "not_available") return null;

  const finalized = view.state === "finalized";
  const interrupted = view.state === "generating" && view.leaseExpired;
  const status = finalized
    ? `Erstellt am ${formatGermanDateTime(view.generatedAt)}`
    : view.state === "failed" && view.errorCode === "identity_unavailable"
      ? "Der Belehrungsnachweis wartet auf die Zuordnung einer Personalnummer aus zvoove. Er wird automatisch erstellt, sobald die Zuordnung vorliegt."
      : view.state === "failed"
      ? "Die Erstellung ist fehlgeschlagen."
      : interrupted
        ? "Die Erstellung wurde unterbrochen."
        : "Wird erstellt…";

  return (
    <div className="flex flex-col gap-3" data-testid="belehrung-completion-document">
      <h2 className="text-base font-semibold text-brand-charcoal">Belehrungsnachweis (PDF)</h2>
      <p className="text-sm text-brand-muted">{status}</p>
      {finalized ? (
        <ReceiptLinks href={href} />
      ) : (
        (view.state === "pending" || view.state === "failed" || interrupted) && retry
      )}
    </div>
  );
}
