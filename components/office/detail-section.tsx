import type { ReactNode } from "react";

type DetailSectionProps = {
  title: string;
  children: ReactNode;
};

// Read-only counterpart to components/onboarding/review-section.tsx —
// no editable/editHref, since Office never edits applicant data in this
// ticket. Every "label/value list" section on the detail page
// (Persönliche Daten, Adresse, Beschäftigung, Bank & Steuer, Zusätzliche
// Angaben, Einreichung) renders as one of these wrapping a <dl> of
// DetailRow — the one genuinely repeated shape across six sections.
export function DetailSection({ title, children }: DetailSectionProps) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-brand-border bg-white p-4 sm:p-5">
      <h2 className="text-base font-semibold text-brand-charcoal">{title}</h2>
      <dl>{children}</dl>
    </section>
  );
}
