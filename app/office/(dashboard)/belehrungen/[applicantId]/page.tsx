import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Card } from "@/components/ui/card";
import { BelehrungenInvitationPanel } from "@/components/office/belehrungen-invitation-panel";
import { resolveBelehrungenSendMode } from "@/lib/belehrungen/config";
import { getBelehrungInvitationState } from "@/lib/office/belehrung-invitation-service";
import { CompletionDocumentCard } from "@/components/belehrungen/completion-document-card";
import { CompletionRetryButton } from "@/components/belehrungen/completion-retry-button";
import { getOfficeCompletionDocument } from "@/lib/belehrungen/completion/service";
import { BelehrungenCompletionExportStatus } from "@/components/office/belehrungen-completion-export-status";
import { getOfficeCompletionExport } from "@/lib/zvoove/outbound/completion-export-rpc";
import { BelehrungenTransferResolutions } from "@/components/office/belehrungen-transfer-resolutions";
import { listBelehrungTransferResolutions } from "@/lib/office/belehrung-transfer-resolution-service";
import { BelehrungenOshStatus } from "@/components/office/belehrungen-osh-status";
import { BelehrungenOshManualPanel } from "@/components/office/belehrungen-osh-manual-panel";
import { BLOCK_REASON_LABELS, MANUAL_OSH_TRAINING_LABELS } from "@/lib/office/belehrung-osh-manual-types";
import { deriveOshDisplayStatus, OSH_DISPLAY_LABELS } from "@/lib/office/belehrung-osh-status-labels";
import { listOfficeOshExports } from "@/lib/zvoove/outbound/osh-export-rpc";
import { getOfficeBelehrungOshStatus } from "@/lib/office/belehrung-osh-status";
import { BelehrungenProgressCard } from "@/components/office/belehrungen-progress-card";
import { getOfficeBelehrungEmployee, getOfficeBelehrungProgress } from "@/lib/office/belehrungen-service";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { resolveOfficeBranch } from "@/lib/office/session";

export const metadata: Metadata = {
  title: "Belehrungen Mitarbeiter | PowerPeople Office",
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type OfficeBelehrungEmployeePageProps = {
  params: Promise<{ applicantId: string }>;
};

// Simplified employee page: name, Personalnummer, email, phone — nothing
// else from the onboarding profile. A malformed id, an unknown id,
// another branch's employee and an employee without a confirmed Zvoove
// export are all the same real 404.
export default async function OfficeBelehrungEmployeePage({ params }: OfficeBelehrungEmployeePageProps) {
  const session = await resolveOfficeBranch();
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

  const invitationState = await getBelehrungInvitationState(applicantId, session.branch);
  if (!invitationState) {
    notFound();
  }

  const progress = await getOfficeBelehrungProgress(applicantId, session.branch);
  const completion = await getOfficeCompletionDocument(applicantId, session.branch);
  const completionExport = await getOfficeCompletionExport(applicantId, session.branch);

  const transferResolutions = await listBelehrungTransferResolutions(applicantId, session.branch);
  const oshStatus = await getOfficeBelehrungOshStatus(applicantId);
  // This employee's records that still need attention (branch-scoped by the database function).
  const oshOpen = await listOfficeOshExports(session.branch);
  const oshManualRows = (oshOpen === "error" ? [] : oshOpen)
    .filter((r) => r.applicantId === applicantId)
    .map((r) => ({
      exportId: r.exportId,
      training: MANUAL_OSH_TRAINING_LABELS[r.training],
      statusLabel: OSH_DISPLAY_LABELS[deriveOshDisplayStatus(r.status, r.zvooveResourceType)],
      detail: r.blockReason ? BLOCK_REASON_LABELS[r.blockReason] : null,
    }));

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
          href="/office/belehrungen"
          className="text-sm font-medium text-brand-pink outline-none hover:text-brand-pink-hover focus-visible:ring-2 focus-visible:ring-brand-pink focus-visible:ring-offset-2"
        >
          ← Zurück zu Belehrungen
        </Link>
        <h1 className="mt-2 text-xl font-semibold text-brand-charcoal">
          {formatApplicantName(employee.firstName, employee.lastName)}
        </h1>
      </div>

      <Card>
        {/* One column at every breakpoint: one field per row, in order. */}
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

      {completion && completion.state !== "not_available" && (
        <Card>
          <CompletionDocumentCard
            view={completion}
            href={`/office/belehrungen/${applicantId}/completion`}
            retry={<CompletionRetryButton applicantId={applicantId} />}
          />
        </Card>
      )}

      {completionExport && (
        <Card>
          <BelehrungenCompletionExportStatus applicantId={applicantId} view={completionExport} />
        </Card>
      )}

      {transferResolutions && transferResolutions.length > 0 && (
        <Card>
          <BelehrungenTransferResolutions items={transferResolutions} />
        </Card>
      )}

      {oshStatus === null ? (
        <Card>
          <p role="alert" className="text-sm text-red-600" data-testid="belehrungen-osh-status-error">
            Der Übertragungsstatus an zvoove konnte nicht geladen werden. Bitte laden Sie die Seite neu.
          </p>
        </Card>
      ) : (
        oshStatus.length > 0 && (
          <Card>
            <BelehrungenOshStatus items={oshStatus} />
            {oshManualRows.length > 0 && (
              <div className="mt-4 border-t border-brand-border pt-4">
                <h3 className="mb-2 text-sm font-semibold text-brand-charcoal">Jetzt übertragen</h3>
                <BelehrungenOshManualPanel rows={oshManualRows} preselect />
              </div>
            )}
          </Card>
        )
      )}

      <Card>
        <BelehrungenInvitationPanel
          applicantId={applicantId}
          mode={resolveBelehrungenSendMode()}
          state={invitationState}
        />
      </Card>
    </div>
  );
}
