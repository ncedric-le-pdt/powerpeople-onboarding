import type { ReactNode } from "react";

type DetailSectionProps = {
  title: string;
  children: ReactNode;
  /** Optional control on the right of the heading (staff Bearbeiten). */
  headerAction?: ReactNode;
};

// Read-only label/value card. Every "label/value list" section on the
// detail page (Persönliche Daten, Adresse, Beschäftigung, Bank & Steuer,
// Zusätzliche Angaben, Einreichung) renders as one of these wrapping a
// <dl> of DetailRow — the one genuinely repeated shape across the
// sections. Staff Bearbeiten adds the optional headerAction (the
// "Bearbeiten" control); without it the card is exactly as before.
export function DetailSection({ title, children, headerAction }: DetailSectionProps) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-brand-border bg-white p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-brand-charcoal">{title}</h2>
        {headerAction}
      </div>
      <dl>{children}</dl>
    </section>
  );
}
