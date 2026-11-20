import Link from "next/link";
import { Search } from "lucide-react";

type LohnSearchFormProps = {
  /** Bare path of the list; the form submits to it via GET and "Zurücksetzen" links to it. */
  basePath: string;
  search: string | null;
};

/** No-JS GET search form. It carries no page field, so a new search always starts on page 1. */
export function LohnSearchForm({ basePath, search }: LohnSearchFormProps) {
  return (
    <form method="get" action={basePath} role="search" className="flex flex-wrap items-center gap-2">
      <input
        name="search"
        type="search"
        defaultValue={search ?? ""}
        maxLength={100}
        aria-label="Bewerber:innen suchen"
        placeholder="Name oder Personalnummer"
        className="w-full rounded-lg border border-brand-border bg-white px-4 py-2.5 text-brand-charcoal outline-none transition focus:border-brand-pink focus:ring-2 focus:ring-brand-pink/30 sm:w-80"
      />
      <button
        type="submit"
        className="inline-flex items-center justify-center gap-2 rounded-lg bg-white px-4 py-2.5 text-sm font-medium text-brand-charcoal ring-1 ring-inset ring-brand-border outline-none transition hover:bg-brand-bg-secondary focus-visible:ring-2 focus-visible:ring-brand-pink"
      >
        <Search className="size-4" aria-hidden="true" />
        Suchen
      </button>
      {search ? (
        <Link
          href={basePath}
          className="text-sm font-semibold text-brand-pink underline-offset-2 hover:underline"
        >
          Zurücksetzen
        </Link>
      ) : null}
    </form>
  );
}

export function LohnNoSearchResults({ basePath, search }: { basePath: string; search: string }) {
  return (
    <>
      <p>Keine Treffer für „{search}“.</p>
      <Link href={basePath} className="mt-2 inline-block font-semibold text-brand-pink underline-offset-2 hover:underline">
        Zurücksetzen
      </Link>
    </>
  );
}
