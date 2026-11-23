import Link from "next/link";
import { OperationalOutcomeControls } from "@/components/office/operational-outcome-controls";

export type DashboardRowActions = { canMarkNichtAngetreten: boolean; canMarkManuellErledigt: boolean };

type DashboardApplicantRowProps = {
  applicantId: string;
  name: string;
  href: string;
  /** Right-hand text (a date). */
  meta: string;
  /** Eligibility of THIS applicant as decided by PostgreSQL; missing or all false renders no actions. */
  actions?: DashboardRowActions;
};

/**
 * One applicant row of a dashboard box: the name opens the detail page, "Nicht angetreten" / "Manuell erledigt"
 * sit right next to it and act on this row's applicant only. Wraps on narrow screens (name, then actions, then
 * the date). The actions are the existing OperationalOutcomeControls: confirmation dialog, one submission at a
 * time, router.refresh() afterwards, so counts and all lists reload from the database.
 */
export function DashboardApplicantRow({ applicantId, name, href, meta, actions }: DashboardApplicantRowProps) {
  return (
    <div
      data-testid="dashboard-row"
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 transition hover:bg-brand-bg-secondary/60 sm:px-5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
        <Link
          href={href}
          className="font-medium text-brand-charcoal outline-none hover:underline focus-visible:underline"
        >
          {name}
        </Link>
        {actions && (actions.canMarkNichtAngetreten || actions.canMarkManuellErledigt) ? (
          <OperationalOutcomeControls
            applicantId={applicantId}
            applicantName={name}
            canMarkNichtAngetreten={actions.canMarkNichtAngetreten}
            canMarkManuellErledigt={actions.canMarkManuellErledigt}
          />
        ) : null}
      </div>
      <span className="text-xs text-brand-muted">{meta}</span>
    </div>
  );
}
