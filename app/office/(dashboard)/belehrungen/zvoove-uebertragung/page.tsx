import Link from "next/link";
import type { Metadata } from "next";
import { Card } from "@/components/ui/card";
import { BelehrungenOshManualPanel, type OshManualRowView } from "@/components/office/belehrungen-osh-manual-panel";
import { formatApplicantName } from "@/lib/office/applicant-labels";
import { BLOCK_REASON_LABELS, MANUAL_OSH_TRAINING_LABELS } from "@/lib/office/belehrung-osh-manual-types";
import { deriveOshDisplayStatus, OSH_DISPLAY_LABELS } from "@/lib/office/belehrung-osh-status-labels";
import { resolveOfficeBranch } from "@/lib/office/session";
import { listOfficeOshExports } from "@/lib/zvoove/outbound/osh-export-rpc";

export const metadata: Metadata = { title: "zvoove-Übertragung | PowerPeople Office" };

// Server Component. The list comes from a branch-scoped database function: another branch's records are not
// returned. A failed load is thrown (error boundary), never rendered as an empty list.
export default async function OfficeOshTransferPage() {
  const session = await resolveOfficeBranch();
  if (!session.valid) return null;

  const rows = await listOfficeOshExports(session.branch);
  if (rows === "error") throw new Error("Failed to load OSH transfer records");

  // The panel shows each employee once (name + Personalnummer) with their Belehrung records grouped beneath;
  // every record keeps its own status and checkbox.
  const views: OshManualRowView[] = rows.map((r) => {
    const displayStatus = deriveOshDisplayStatus(r.status, r.zvooveResourceType);
    return {
      exportId: r.exportId,
      employee: `${formatApplicantName(r.firstName, r.lastName)} (${r.personalnummer})`,
      employeeName: formatApplicantName(r.firstName, r.lastName),
      personalnummer: r.personalnummer,
      training: MANUAL_OSH_TRAINING_LABELS[r.training],
      statusLabel: OSH_DISPLAY_LABELS[displayStatus],
      waitingForEmployee: displayStatus === "waiting_for_employee",
      detail: r.blockReason ? BLOCK_REASON_LABELS[r.blockReason] : null,
    };
  });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link href="/office/belehrungen" className="text-sm font-medium text-brand-pink hover:text-brand-pink-hover">
          ← Zurück zu Belehrungen
        </Link>
        <h1 className="mt-2 text-xl font-semibold text-brand-charcoal">Übertragung an zvoove</h1>
        <p className="mt-1 text-sm text-brand-muted">
          Belehrungstermine, die noch nicht in zvoove stehen. Die Übertragung läuft weiterhin automatisch; hier können Sie einzelne
          Datensätze prüfen und nach Bestätigung sofort verarbeiten.
        </p>
      </div>
      <Card>
        {views.length === 0 ? (
          <p className="text-sm text-brand-muted">Keine offenen Übertragungen.</p>
        ) : (
          <BelehrungenOshManualPanel rows={views} preselect={false} />
        )}
      </Card>
    </div>
  );
}
