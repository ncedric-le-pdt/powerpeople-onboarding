import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";

type DashboardSectionProps = {
  title: string;
  emptyMessage: string;
  isEmpty: boolean;
  children: ReactNode;
};

/**
 * Shared "titled section, list or empty-state Card" shell for the three
 * dashboard list sections (Benötigt Aufmerksamkeit, Zuletzt eingereicht,
 * Exportbereit) — every section needs a meaningful empty state (Ticket
 * 5.13.5 §12), never a blank card. Each section still owns its own row
 * markup as children; only this outer shell is shared, since the three
 * sections' row content genuinely differs (badge vs. no badge, one line
 * vs. two).
 */
export function DashboardSection({ title, emptyMessage, isEmpty, children }: DashboardSectionProps) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold text-brand-charcoal">{title}</h2>
      {isEmpty ? (
        <Card className="flex min-h-[100px] items-center justify-center p-6 text-center text-sm text-brand-muted">
          {emptyMessage}
        </Card>
      ) : (
        <Card className="flex flex-col divide-y divide-brand-border p-0">{children}</Card>
      )}
    </section>
  );
}
