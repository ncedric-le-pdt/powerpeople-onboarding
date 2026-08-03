import type { ReactNode } from "react";
import Link from "next/link";

type ReviewSectionProps = {
  title: string;
  editHref?: string;
  editable: boolean;
  children: ReactNode;
};

export function ReviewSection({ title, editHref, editable, children }: ReviewSectionProps) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-brand-border p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-brand-charcoal">{title}</h2>
        {editable && editHref && (
          <Link
            href={editHref}
            className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
          >
            Bearbeiten
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}
