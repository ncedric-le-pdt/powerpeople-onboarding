"use client";

import Link from "next/link";
import { useState } from "react";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { BelehrungenView, OfficeBelehrungListItem } from "@/lib/office/belehrungen-types";

type BelehrungenEmployeeTableProps = {
  view: BelehrungenView;
  items: OfficeBelehrungListItem[];
};

const DATE_COLUMN: Record<BelehrungenView, { header: string; pick: (item: OfficeBelehrungListItem) => string | null }> = {
  exportiert: { header: "Exportiert am", pick: (item) => item.exportedAt },
  geschickt: { header: "Geschickt am", pick: (item) => item.invitedAt },
  noch_offen: { header: "Geschickt am", pick: (item) => item.invitedAt },
  abgegeben: { header: "Abgegeben am", pick: (item) => item.submittedAt },
};

/**
 * One row per employee: name (links to the simplified Belehrungen
 * detail page), Personalnummer and one view-specific date. Deliberately
 * no email/phone here — those appear on the detail page only.
 *
 * The whole row is clickable through a "stretched link": the name link
 * is the row's only interactive element for navigation and its ::after
 * overlay covers the <tr> (which is `relative`). That keeps the table
 * semantic, keeps one real focusable link for keyboard users, and needs
 * no onClick handler, so nothing can double-navigate or bubble. The
 * checkbox cell is lifted above the overlay (`relative z-10`), so
 * clicking a checkbox never navigates.
 *
 * The Exportiert view is selectable (checkbox per row plus select-all
 * on the current page). B1 only prepares this: nothing is sent and no
 * action button exists. B2 attaches "Belehrung senden" (single and bulk,
 * with confirmation) to the selection held here.
 */
export function BelehrungenEmployeeTable({ view, items }: BelehrungenEmployeeTableProps) {
  const dateColumn = DATE_COLUMN[view];
  const selectable = view === "exportiert";
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  const allSelected = items.length > 0 && items.every((item) => selected.has(item.applicantId));

  function toggle(applicantId: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(applicantId)) next.delete(applicantId);
      else next.add(applicantId);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(items.map((item) => item.applicantId)));
  }

  return (
    <div>
      {selectable && (
        <p className="px-4 pt-3 text-sm text-brand-muted sm:px-5" aria-live="polite" data-testid="selection-summary">
          {selected.size === 0
            ? "Kein Mitarbeiter ausgewählt"
            : `${selected.size} ausgewählt`}
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-brand-border text-xs uppercase tracking-wide text-brand-muted">
              {selectable && (
                <th scope="col" className="w-10 px-4 py-3 sm:px-5">
                  <input
                    type="checkbox"
                    aria-label="Alle Mitarbeiter dieser Seite auswählen"
                    checked={allSelected}
                    onChange={toggleAll}
                    className="size-4 accent-brand-pink"
                  />
                </th>
              )}
              <th scope="col" className="px-4 py-3 font-medium sm:px-5">Name</th>
              <th scope="col" className="px-4 py-3 font-medium sm:px-5">Personalnummer</th>
              <th scope="col" className="px-4 py-3 font-medium sm:px-5">{dateColumn.header}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-brand-border">
            {items.map((item) => {
              const name = formatApplicantName(item.firstName, item.lastName);
              return (
                <tr
                  key={item.applicantId}
                  className="relative cursor-pointer transition hover:bg-brand-bg-secondary/60 focus-within:bg-brand-bg-secondary/60"
                >
                  {selectable && (
                    <td className="relative z-10 px-4 py-3 sm:px-5">
                      <input
                        type="checkbox"
                        aria-label={`${name} auswählen`}
                        checked={selected.has(item.applicantId)}
                        onChange={() => toggle(item.applicantId)}
                        className="size-4 accent-brand-pink"
                      />
                    </td>
                  )}
                  <td className="px-4 py-3 sm:px-5">
                    <Link
                      href={`/office/belehrungen/${item.applicantId}`}
                      className="font-medium text-brand-charcoal outline-none after:absolute after:inset-0 hover:text-brand-pink focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
                    >
                      {name}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-brand-charcoal sm:px-5">{item.personalnummer}</td>
                  <td className="px-4 py-3 text-brand-muted sm:px-5">{formatGermanDateTime(dateColumn.pick(item))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
