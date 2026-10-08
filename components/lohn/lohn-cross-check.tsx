import { clsx } from "clsx";
import type { CrossCheckGroup, CrossCheckResult } from "@/lib/lohn/cross-check";
import type { StaffEditRenderer } from "@/components/staff-edit/renderer";
import type { StaffSection } from "@/lib/staff-edit/field-registry";

type LohnCrossCheckProps = {
  result: CrossCheckResult;
  /** Staff Bearbeiten for the groups that map to an editable section. */
  edit?: StaffEditRenderer;
};

const EMPTY = "–";

// Which Bearbeiten section a comparison group edits. The contact group
// (E-Mail, Telefon) has none of its own: the E-Mail is never edited here and
// the phone belongs to the Adresse section; the permit group's dates are
// edited in the Aufenthalt card below.
const GROUP_SECTIONS: Partial<Record<CrossCheckGroup["key"], StaffSection>> = {
  person: "personal",
  address: "address",
  bank: "bank",
};

function GroupCard({ group, edit }: { group: CrossCheckGroup; edit?: StaffEditRenderer }) {
  const section = GROUP_SECTIONS[group.key];
  const card = (
    <section
      aria-labelledby={`crosscheck-${group.key}`}
      className="flex flex-col gap-3 rounded-xl border border-brand-border bg-white p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`crosscheck-${group.key}`} className="text-base font-semibold text-brand-charcoal">
          {group.title}
        </h3>
        {edit && section ? edit.action : null}
      </div>
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="text-xs text-brand-muted">
            <th scope="col" className="w-1/3 pb-1.5 pr-3 font-medium">
              Feld
            </th>
            <th scope="col" className="pb-1.5 pr-3 font-medium">
              PowerPeople
            </th>
            <th scope="col" className="pb-1.5 font-medium">
              An Zvoove übertragen
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-border">
          {group.rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" className="py-1.5 pr-3 align-top font-normal text-brand-muted">
                {row.label}
              </th>
              <td className="break-words py-1.5 pr-3 align-top text-brand-charcoal">{row.powerpeople ?? EMPTY}</td>
              <td className={clsx("break-words py-1.5 align-top", row.sent ? "font-medium text-brand-charcoal" : "text-brand-muted")}>
                {row.sent ?? EMPTY}
                {row.sent === null && (row.note || row.powerpeople) && (
                  <span className="mt-0.5 block text-xs font-normal text-brand-muted">
                    {row.note ?? "Wird nicht übertragen; der Zvoove-Wert bleibt unverändert."}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
  return edit && section ? edit.wrap(section, card) : card;
}

/**
 * Field-by-field comparison basis for the Zvoove PDL screen: what
 * PowerPeople holds next to what the export actually writes. Only
 * exported fields appear here.
 */
export function LohnCrossCheck({ result, edit }: LohnCrossCheckProps) {
  return (
    <div className="flex flex-col gap-4">
      {result.exportBlocked && (
        <p role="status" className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800">
          Die Daten dieser Person können aktuell nicht vollständig exportiert werden (ungültige IBAN oder nicht
          zuordenbares Land). Die Spalte „An Zvoove übertragen“ bleibt deshalb leer.
        </p>
      )}
      {result.groups.map((group) => (
        <GroupCard key={group.key} group={group} edit={edit} />
      ))}
    </div>
  );
}
