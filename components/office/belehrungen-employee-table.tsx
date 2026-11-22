"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { BelehrungenInvitationDialog } from "@/components/office/belehrungen-invitation-dialog";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import { BELEHRUNGEN_BULK_MAX, SEND_MODE_NOTICES, type BelehrungenSendMode } from "@/lib/belehrungen/invitation-types";
import type { BelehrungenView, OfficeBelehrungListItem } from "@/lib/office/belehrungen-types";

type BelehrungenEmployeeTableProps = {
  view: BelehrungenView;
  items: OfficeBelehrungListItem[];
  sendMode: BelehrungenSendMode;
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
 * The whole row is clickable through a row-level onClick (router.push to
 * that row's own applicantId), the same pattern as ApplicantTable. The
 * earlier "stretched link" (`::after` overlay inside a `relative <tr>`)
 * relied on the <tr> being the containing block of an absolutely
 * positioned descendant, which browsers do not resolve consistently for
 * table rows: the overlay then escapes its row and every click lands on
 * one fixed row's link, so every employee opened the same detail page.
 * The name stays a real <a> for keyboard and screen-reader users; clicks
 * that originate in a link, checkbox or button never trigger row
 * navigation.
 *
 * The Exportiert view is selectable (checkbox per row plus select-all
 * on the current page). "Belehrung senden" opens the review dialog for
 * the selection (single or bulk, at most BELEHRUNGEN_BULK_MAX); nothing
 * is sent without the confirmation step in that dialog.
 */
function isInteractiveElement(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest("a, button, input, label, select, textarea") !== null;
}

export function BelehrungenEmployeeTable({ view, items, sendMode }: BelehrungenEmployeeTableProps) {
  const router = useRouter();
  const [dialogOpen, setDialogOpen] = useState(false);
  const dateColumn = DATE_COLUMN[view];
  const selectable = view === "exportiert";
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  // Historical (paper) employees are never part of the default bulk selection. One of them can be selected on its
  // own for an individual invitation (with confirmation in the dialog); mixing them into a selection is not possible.
  const bulkItems = items.filter((item) => !item.isHistorical);
  const historicalIds = new Set(items.filter((item) => item.isHistorical).map((item) => item.applicantId));
  const allSelected = bulkItems.length > 0 && bulkItems.every((item) => selected.has(item.applicantId));

  function toggle(applicantId: string) {
    setSelected((current) => {
      if (current.has(applicantId)) {
        const next = new Set(current);
        next.delete(applicantId);
        return next;
      }
      if (historicalIds.has(applicantId)) return new Set([applicantId]);
      const next = new Set(Array.from(current).filter((id) => !historicalIds.has(id)));
      next.add(applicantId);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(bulkItems.map((item) => item.applicantId)));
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
      {selectable && (
        <div className="flex flex-col gap-2 px-4 pt-2 sm:px-5">
          {SEND_MODE_NOTICES[sendMode] && (
            <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900" data-testid="send-mode-notice">
              {SEND_MODE_NOTICES[sendMode]}
            </p>
          )}
          <div>
            <Button
              type="button"
              className="px-4 py-2 text-sm"
              disabled={selected.size === 0 || selected.size > BELEHRUNGEN_BULK_MAX || sendMode === "off"}
              onClick={() => setDialogOpen(true)}
            >
              Belehrung senden
            </Button>
            {selected.size > BELEHRUNGEN_BULK_MAX && (
              <span role="alert" className="ml-3 text-sm text-red-600">
                Höchstens {BELEHRUNGEN_BULK_MAX} Mitarbeiter auf einmal.
              </span>
            )}
          </div>
        </div>
      )}
      {dialogOpen && (
        <BelehrungenInvitationDialog
          kind="initial"
          applicantIds={Array.from(selected)}
          mode={sendMode}
          onClose={(changed) => {
            setDialogOpen(false);
            if (changed) {
              setSelected(new Set());
              router.refresh();
            }
          }}
        />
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
                  data-testid="belehrung-row"
                  data-applicant-id={item.applicantId}
                  onClick={(event) => {
                    if (isInteractiveElement(event.target)) return;
                    router.push(`/office/belehrungen/${item.applicantId}`);
                  }}
                  className="cursor-pointer transition hover:bg-brand-bg-secondary/60 focus-within:bg-brand-bg-secondary/60"
                >
                  {selectable && (
                    <td className="px-4 py-3 sm:px-5">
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
                      className="font-medium text-brand-charcoal outline-none hover:text-brand-pink focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
                    >
                      {name}
                    </Link>
                    {item.isHistorical && (
                      <span
                        className="ml-2 inline-block rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900"
                        data-testid="historical-marker"
                        title="Vor dem Start der digitalen Belehrung exportiert; Papier-Belehrung bereits unterschrieben."
                      >
                        Historisch (Papier)
                      </span>
                    )}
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
