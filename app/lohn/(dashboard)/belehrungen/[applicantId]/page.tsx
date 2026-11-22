import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Card } from "@/components/ui/card";
import { BelehrungenProgressCard } from "@/components/office/belehrungen-progress-card";
import { getOfficeBelehrungEmployee, getOfficeBelehrungProgress } from "@/lib/office/belehrungen-service";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { verifyLohnSession } from "@/lib/lohn/session";

export const metadata: Metadata = {
  title: "Belehrungen Mitarbeiter | PowerPeople Lohn",
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PageProps = {
  params: Promise<{ applicantId: string }>;
};

// Read-only Belehrungen detail for Lohn. Every employee in the Lohn Belehrungen lists (a confirmed zvoove export
// of the caller's branch) can be opened here, independent of the Lohn review work list, so no list row leads to a
// 404. The branch comes from the verified Lohn session (never from the URL or browser); the database functions
// answer "not found" for an unknown id, another branch's employee and an employee without a confirmed export.
// There are no actions on this page.
export default async function LohnBelehrungEmployeePage({ params }: PageProps) {
  const session = await verifyLohnSession();
  if (!session.valid) {
    return null;
  }

  const { applicantId } = await params;
  if (!UUID_PATTERN.test(applicantId)) {
    notFound();
  }

  const employee = await getOfficeBelehrungEmployee(applicantId, session.branch);
  if (!employee) {
    notFound();
  }
  const progress = await getOfficeBelehrungProgress(applicantId, session.branch);

  const rows: { label: string; value: string | null }[] = [
    { label: "Name", value: formatApplicantName(employee.firstName, employee.lastName) },
    { label: "Personalnummer", value: employee.personalnummer },
    { label: "E-Mail", value: employee.email },
    { label: "Telefon", value: employee.phone },
  ];

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link
          href="/lohn/belehrungen"
          className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
        >
          ← Zurück zu Belehrungen
        </Link>
        <h1 className="mt-2 text-xl font-semibold text-brand-charcoal">
          {formatApplicantName(employee.firstName, employee.lastName)}
        </h1>
        <p className="mt-1 text-sm text-brand-muted">Nur Ansicht.</p>
      </div>

      <Card>
        <dl className="flex flex-col gap-2" data-testid="employee-fields">
          {rows.map((row) => (
            <div key={row.label} className="flex min-w-0 items-baseline gap-3">
              <dt className="w-36 shrink-0 text-sm font-medium text-brand-muted">{row.label}:</dt>
              <dd className="min-w-0 text-sm text-brand-charcoal [overflow-wrap:anywhere]">{row.value?.trim() ? row.value : "–"}</dd>
            </div>
          ))}
        </dl>
      </Card>

      {progress && progress.stages.length > 0 && (
        <Card>
          <BelehrungenProgressCard progress={progress} />
        </Card>
      )}
    </div>
  );
}
