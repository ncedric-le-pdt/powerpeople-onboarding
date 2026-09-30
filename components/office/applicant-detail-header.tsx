import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { ApplicantStatusBadge } from "@/components/office/applicant-status-badge";
import { formatApplicantName, formatGermanDateTime } from "@/lib/office/applicant-labels";
import type { OfficeApplicantDetail } from "@/lib/office/applicant-detail-service";

type ApplicantDetailHeaderProps = {
  detail: OfficeApplicantDetail;
  /** Optional Previous/Next applicant controls, shown on the same row as the back link. */
  navigation?: ReactNode;
};

export function ApplicantDetailHeader({ detail, navigation }: ApplicantDetailHeaderProps) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/office/applicants"
          className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-brand-muted outline-none transition hover:text-brand-pink focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Zurück zu Bewerber:innen
        </Link>
        {navigation}
      </div>

      <div className="flex flex-col gap-2 rounded-2xl border border-brand-border bg-white p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div>
          <h1 className="text-xl font-semibold text-brand-charcoal">
            {formatApplicantName(detail.firstName, detail.lastName)}
          </h1>
          <p className="mt-1 text-sm text-brand-muted">{detail.email}</p>
        </div>
        <div className="flex flex-col items-start gap-1.5 sm:items-end">
          <ApplicantStatusBadge status={detail.status} />
          <p className="text-sm text-brand-muted">Schritt {detail.currentStep}</p>
          <p className="text-sm text-brand-muted">Letzte Aktivität: {formatGermanDateTime(detail.lastActivityAt)}</p>
        </div>
      </div>
    </div>
  );
}
