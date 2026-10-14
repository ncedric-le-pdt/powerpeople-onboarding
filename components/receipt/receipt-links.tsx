
type ReceiptLinksProps = {
  /** Authenticated route that serves the verified PDF, e.g. /office/applicants/<id>/receipt. */
  href: string;
};

const LINK_STYLES =
  "inline-flex items-center justify-center rounded-lg bg-white px-6 py-3 font-semibold text-brand-pink outline-none ring-1 ring-inset ring-brand-pink/30 transition hover:bg-brand-pink/5 focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2";

/**
 * Öffnen / Herunterladen for the Einreichungsnachweis. Plain links to an authenticated route (no
 * storage URL, no client code): the route verifies session, authorization and the stored SHA-256.
 * Shared by Office and Lohn.
 */
export function ReceiptLinks({ href }: ReceiptLinksProps) {
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <a href={href} target="_blank" rel="noopener noreferrer" className={LINK_STYLES}>
        Öffnen
      </a>
      <a href={`${href}?download=1`} className={LINK_STYLES}>
        Herunterladen
      </a>
    </div>
  );
}
